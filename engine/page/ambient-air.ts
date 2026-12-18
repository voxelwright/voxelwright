// Camera-wrapped toroidal GPU ambient-life volumes (#1558):
//   0. Sunlit daytime dust & pollen motes (sample `SUNLIT` shadow map in VS; culled in deep shadow)
//   1. Nighttime streetlamp moths (orbital vertex-shader 2-triangle wing flutter around active `LocalLights` lamps)
//   2. Micro ambient insects (sparse park/alley butterflies & gnats with pure VS 2-triangle wing flap)
//   3. High-altitude coastal seagulls (wheeling thermal circles with pure VS 2-triangle wing glide/beat)
//   4. Wind-blown leaves & blossom petals (f64-wrapped wind advection + 3D VS tumble, lit by sun + local lamps)
//   5. Manhole / street-vent steam wisps (sparse street-grid rising curling wisps driven by wind & weather)
//
// Zero per-frame CPU particle updates or heap allocations: a single 256-byte uniform block is uploaded
// via `queue.writeBuffer`, and each active class executes 1 instanced draw call (`firstInstance = 0`)
// using an immutable dynamic-offset class-slot buffer, depth-tested against unified infinite reversed-Z
// `to.depth` (`NEAR / d`) and writing continuous TAA reactive weights into `taa-reactive` (`r8unorm`).
import { FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import { GLOBALS, GLOBALS_BYTES, sunlitText, type Marcher, type View } from './march.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT } from './lights.ts'
import type { QualityTier } from './perf-mode.ts'
import { nightWeight } from './style.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createRenderPipelineAsync, registerWarmDraw, warmupGroup } from './pipeline-registry.ts'

export const AMBIENT_CLASS_DUST = 0
export const AMBIENT_CLASS_MOTHS = 1
export const AMBIENT_CLASS_INSECTS = 2
export const AMBIENT_CLASS_BIRDS = 3
export const AMBIENT_CLASS_LEAVES = 4
export const AMBIENT_CLASS_STEAM = 5
export const AMBIENT_CLASS_COUNT = 6

/** Toroidal wrap box dimensions in 10 cm world cells per class. */
export const DUST_SPAN: readonly [number, number, number] = [220, 120, 220]
export const INSECT_SPAN: readonly [number, number, number] = [260, 85, 260]
export const BIRD_SPAN: readonly [number, number, number] = [1800, 240, 1800]
export const LEAF_SPAN: readonly [number, number, number] = [320, 110, 320]
export const STEAM_SPAN: readonly [number, number, number] = [260, 90, 260]

export interface AmbientAirTierBudget {
  readonly dust: number
  readonly mothsPerLamp: number
  readonly maxLampSlots: number
  readonly insects: number
  readonly birds: number
  readonly leaves: number
  readonly steamVents: number
  readonly wispsPerVent: number
}

/** Per-tier GPU instance budgets (0% CPU frame cost; smoothly scaled from Ultra down to Phone/Min). */
export const AMBIENT_AIR_TIERS: Readonly<Record<QualityTier | 'phone', AmbientAirTierBudget>> = {
  ultra: { dust: 1280, mothsPerLamp: 8, maxLampSlots: 64, insects: 160, birds: 48, leaves: 300, steamVents: 20, wispsPerVent: 5 },
  high: { dust: 960, mothsPerLamp: 6, maxLampSlots: 56, insects: 120, birds: 36, leaves: 220, steamVents: 16, wispsPerVent: 5 },
  med: { dust: 560, mothsPerLamp: 4, maxLampSlots: 36, insects: 72, birds: 22, leaves: 128, steamVents: 10, wispsPerVent: 4 },
  min: { dust: 260, mothsPerLamp: 3, maxLampSlots: 20, insects: 32, birds: 10, leaves: 56, steamVents: 8, wispsPerVent: 4 },
  phone: { dust: 220, mothsPerLamp: 3, maxLampSlots: 16, insects: 28, birds: 8, leaves: 48, steamVents: 6, wispsPerVent: 4 },
}

export function ambientAirBudgetFor(tier: QualityTier, phone: boolean): AmbientAirTierBudget {
  if (phone) return tier === 'min' ? AMBIENT_AIR_TIERS.phone : AMBIENT_AIR_TIERS.min
  return AMBIENT_AIR_TIERS[tier] ?? AMBIENT_AIR_TIERS.high
}

const UNIFORM_BYTES = 256
const CLASS_SLOT_STRIDE = 256

/** Builds the WGSL source for the toroidal ambient-air pass against the active sun-map side. */
export function buildAmbientAirWgsl(): string {
  const sunlitWgsl = sunlitText(false)
  return /* wgsl */ `
struct AmbientAirU {
  eye: vec3f,         tanHalf: f32,
  right: vec3f,       aspect: f32,
  up: vec3f,          airClock: f32,
  forward: vec3f,     day: f32,
  sunDir: vec3f,      sunDirect: f32,
  wind: vec4f,        // xy = unit windXZ, z = speed (cells/s), w = gustAmp
  weather: vec4f,     // x = rain, y = cloud, z = fog, w = duskNightWeight
  res: vec4f,         // xy = active viewport size, zw = ndcJitter
  dustPhase: vec4f,   // xyz = wrapped phase [0,1), w = groundRelY (anchor-rel cells)
  insectPhase: vec4f, // xyz = wrapped phase [0,1), w = seaRelY (anchor-rel cells)
  birdPhase: vec4f,   // xyz = wrapped phase [0,1), w = coastalWeight (0..1)
  leafPhase: vec4f,   // xyz = wrapped phase [0,1), w = eyeAboveGround (cells)
  steamPhase: vec4f,  // xyz = wrapped phase [0,1), w = steamStrength (0..1)
  sunCol: vec4f,      // rgb = linear sunlit tint, w = hasWorld (0 or 1)
  fillCol: vec4f,     // rgb = linear sky fill, w = wispsPerVent
  info: vec4u,        // x = flags (bit 0 = useSunMap, bit 1 = hasLocalLights), y = mothsPerLamp, z = maxLampSlots, w = pad
}
struct ClassSlot {
  id: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}
@group(0) @binding(0) var<uniform> u: AmbientAirU;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var<uniform> cls: ClassSlot;

${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var<uniform> localLights: LocalLights;
${sunlitWgsl}

const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};
const DUST_BOX = vec3f(${DUST_SPAN[0].toFixed(1)}, ${DUST_SPAN[1].toFixed(1)}, ${DUST_SPAN[2].toFixed(1)});
const INSECT_BOX = vec3f(${INSECT_SPAN[0].toFixed(1)}, ${INSECT_SPAN[1].toFixed(1)}, ${INSECT_SPAN[2].toFixed(1)});
const BIRD_BOX = vec3f(${BIRD_SPAN[0].toFixed(1)}, ${BIRD_SPAN[1].toFixed(1)}, ${BIRD_SPAN[2].toFixed(1)});
const LEAF_BOX = vec3f(${LEAF_SPAN[0].toFixed(1)}, ${LEAF_SPAN[1].toFixed(1)}, ${LEAF_SPAN[2].toFixed(1)});
const STEAM_BOX = vec3f(${STEAM_SPAN[0].toFixed(1)}, ${STEAM_SPAN[1].toFixed(1)}, ${STEAM_SPAN[2].toFixed(1)});

fn pcg(v: u32) -> u32 {
  var state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn hash1(seed: u32) -> f32 {
  return f32(pcg(seed) >> 8u) / 16777216.0;
}

fn hash4(id: u32, salt: u32) -> vec4f {
  let a = pcg(id * 1664525u + salt * 1013904223u + 17u);
  let b = pcg(a ^ 0x9e3779b9u);
  let c = pcg(b ^ 0x85ebca6bu);
  let d = pcg(c ^ 0xc2b2ae35u);
  return vec4f(f32(a >> 8u), f32(b >> 8u), f32(c >> 8u), f32(d >> 8u)) / 16777216.0;
}

fn lampHash(xz: vec2i, slot: u32) -> vec4f {
  let k = (u32(xz.x) * 73856093u) ^ (u32(xz.y) * 19349663u) ^ (slot * 83492791u + 131u);
  return hash4(k, 7u);
}

fn boxEdgeFade(fracPos: vec3f) -> f32 {
  let d = min(fracPos, vec3f(1.0) - fracPos);
  let m = min(d.x, min(d.y, d.z));
  return smoothstep(0.0, 0.16, m);
}

fn boxEdgeFadeXZ(fracXZ: vec2f) -> f32 {
  let d = min(fracXZ, vec2f(1.0) - fracXZ);
  return smoothstep(0.0, 0.14, min(d.x, d.y));
}

fn sampleAirSun(anchorPos: vec3f) -> f32 {
  var vis = 1.0;
  if ((u.info.x & 1u) != 0u && g.levels > 0u) {
    let s = sunlit(anchorPos, vec3f(0.0), 0u);
    if (s >= 0.0) {
      vis = clamp(s, 0.0, 1.0);
    } else if (g.sunMaps != 0u) {
      vis = 0.0;
    }
  }
  return vis;
}

fn sampleAirLocalLight(anchorPos: vec3f) -> vec3f {
  var sum = vec3f(0.0);
  if ((u.info.x & 2u) != 0u && localLights.info.x > 0u) {
    let gxy = vec2i(floor((anchorPos.xz - localLights.grid.xy) * localLights.grid.z));
    if (gxy.x >= 0 && gxy.x < 8 && gxy.y >= 0 && gxy.y < 8) {
      let idx = u32(gxy.y * 8 + gxy.x);
      let packed = localLights.cells[idx >> 1u];
      let masks = select(packed.xy, packed.zw, (idx & 1u) != 0u);
      for (var word = 0u; word < 2u; word++) {
        var mask = select(masks.x, masks.y, word == 1u);
        let baseIdx = word * 32u;
        while (mask != 0u) {
          let bit = countTrailingZeros(mask);
          mask &= mask - 1u;
          let l = localLights.items[baseIdx + bit];
          let toL = l.posRange.xyz - anchorPos;
          let d2 = dot(toL, toL);
          let norm2 = d2 * l.posRange.w;
          if (norm2 < 1.0) {
            let win = 1.0 - norm2 * norm2;
            let att = (win * win) / (1.0 + d2 * l.shape.x);
            var spot = 1.0;
            if (l.dirCone.w > -1.5) {
              let invD = inverseSqrt(max(d2, 4.0));
              let cosA = dot(-toL * invD, l.dirCone.xyz);
              let uCone = clamp((cosA - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
              spot = uCone * uCone * (3.0 - 2.0 * uCone);
            }
            sum += l.colSpot.rgb * (att * spot);
          }
        }
      }
    }
  }
  let peak = max(sum.r, max(sum.g, sum.b));
  return sum / (1.0 + max(peak - 0.5, 0.0) * 1.15);
}

// 4-vertex indexed quad corners (shared index buffer [0, 1, 2, 0, 2, 3] cuts VS invocations by 33%).
fn quadCorner(v: u32) -> vec2f {
  let c = array<vec2f, 4>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, 1.0),
  );
  return c[v & 3u];
}

// 4-vertex indexed 2-triangle flapping wing geometry (shared index buffer [0, 1, 2, 0, 2, 3]):
//   tri 0 = (0:nose, 1:leftTip, 2:tail) -> left wing
//   tri 1 = (0:nose, 2:tail, 3:rightTip) -> right wing
// Returns (wingSide -1/+1, chordAlongFwd -1..+1, isTip 0 or 1).
fn wingVertex(v: u32) -> vec3f {
  let w = array<vec3f, 4>(
    vec3f( 0.0,  1.0, 0.0), vec3f(-1.0, -0.18, 1.0), vec3f( 0.0, -1.0, 0.0), vec3f( 1.0, -0.18, 1.0),
  );
  return w[v & 3u];
}

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) colorAlpha: vec4f,
  @location(2) @interpolate(flat) airInfo: vec4f, // x = classId, y = softFadeDist, z = seed, w = age/aux
  @location(3) linearZ: f32,
}

fn degenerateOut() -> VsOut {
  var o: VsOut;
  o.pos = vec4f(0.0, 0.0, -2.0, 1.0);
  o.uv = vec2f(0.0);
  o.colorAlpha = vec4f(0.0);
  o.airInfo = vec4f(0.0);
  o.linearZ = -1.0;
  return o;
}

fn projectWorld(relPos: vec3f) -> vec4f {
  let d = dot(relPos, u.forward);
  let cx = dot(relPos, u.right) / (u.tanHalf * u.aspect);
  let cy = dot(relPos, u.up) / u.tanHalf;
  return vec4f(cx - u.res.z * d, cy - u.res.w * d, NEAR_Z, d);
}

@vertex fn vs(@builtin(vertex_index) vIdx: u32, @builtin(instance_index) inst: u32) -> VsOut {
  let classId = cls.id;
  let t = u.airClock;
  let rain = u.weather.x;
  let cloud = u.weather.y;
  let fog = u.weather.z;
  let duskNight = u.weather.w;
  let windDir = u.wind.xy;
  let windSpeed = u.wind.z;
  let gustAmp = u.wind.w;

  var out = degenerateOut();
  var keep = false;
  var relCenter = vec3f(0.0);
  var vertRel = vec3f(0.0);
  var uv = vec2f(0.0);
  var color = vec3f(0.0);
  var alpha = 0.0;
  var fadeDist = 2.0;
  var seedVal = 0.0;
  var auxVal = 0.0;

  // ── Class 0: Sunlit daytime dust & pollen motes ──
  if (classId == 0u) {
    let dayGate = smoothstep(0.06, 0.28, u.day) * smoothstep(0.04, 0.22, u.sunDirect) * (1.0 - smoothstep(0.18, 0.65, rain));
    if (dayGate > 0.01) {
      let h0 = hash4(inst, 11u);
      let h1 = hash4(inst, 23u);
      let fracP = fract(h0.xyz - u.dustPhase.xyz);
      let boxFade = boxEdgeFade(fracP);
      let baseRel = (fracP - vec3f(0.5)) * DUST_BOX;
      let ph = h0.w * 6.2831853;
      let swayFreq = 0.24 + h1.x * 0.36;
      let sway = vec3f(
        sin(t * swayFreq + ph) * (1.4 + h1.y * 1.6),
        cos(t * (swayFreq * 0.82) + ph * 1.37) * (1.1 + h1.z * 1.2),
        sin(t * (swayFreq * 0.91) + ph * 2.13) * (1.4 + h1.y * 1.6),
      );
      relCenter = baseRel + sway;
      let distZ = dot(relCenter, u.forward);
      let anchorPos = u.eye + relCenter;
      let aboveSea = smoothstep(u.insectPhase.w + 1.0, u.insectPhase.w + 8.0, anchorPos.y);
      if (distZ > 10.0 && distZ < 200.0 && boxFade > 0.01 && aboveSea > 0.01) {
        let sunVis = sampleAirSun(anchorPos);
        if (sunVis > 0.02) {
          let rd = normalize(relCenter);
          let cosSun = max(dot(rd, u.sunDir), 0.0);
          let mie = 0.62 + 1.45 * pow(cosSun, 3.0);
          let glint = 0.72 + 0.28 * sin(t * (1.8 + h1.w * 2.6) + ph * 3.1);
          let nearFade = smoothstep(10.0, 28.0, distZ);
          let farFade = 1.0 - smoothstep(115.0, 195.0, distZ);
          // Keep sunlit pollen/dust motes grounded in street air shafts instead of floating like bright specks in open cobalt sky or over open ocean.
          let skyFade = 1.0 - smoothstep(0.16, 0.48, rd.y);
          let landDust = mix(0.0, 1.0, smoothstep(u.insectPhase.w + 2.0, u.insectPhase.w + 14.0, u.dustPhase.w));
          let corner = quadCorner(vIdx);
          // Clamp screen footprint to a delicate luminous speck (never snowballs near lens, never sub-pixel flicker).
          let pxWorld = (2.0 * distZ * u.tanHalf) / max(u.res.y, 1.0);
          let baseRadius = 0.18 + h1.x * 0.22;
          let radius = clamp(baseRadius, pxWorld * 1.55, pxWorld * 3.8);
          vertRel = relCenter + (u.right * corner.x + u.up * corner.y) * radius;
          uv = corner;
          let warmTone = mix(vec3f(1.0, 0.94, 0.74), vec3f(1.0, 0.80, 0.44), h1.w);
          color = warmTone * max(u.sunCol.rgb, vec3f(0.55, 0.46, 0.30)) * (mie * glint * 1.95);
          alpha = (0.34 + 0.30 * h1.y) * sunVis * dayGate * boxFade * nearFade * farFade * aboveSea * skyFade * landDust;
          fadeDist = 2.8;
          seedVal = h0.w;
          auxVal = sunVis;
          keep = alpha > 0.004;
        }
      }
    }
  } else if (classId == 1u) {
    // ── Class 1: Nighttime streetlamp moths ──
    let nightGate = smoothstep(0.02, 0.32, duskNight) * (1.0 - smoothstep(0.45, 0.92, rain));
    let perLamp = max(u.info.y, 1u);
    let lampIdx = inst / perLamp;
    let mothSlot = inst % perLamp;
    if (nightGate > 0.01 && (u.info.x & 2u) != 0u && lampIdx < localLights.info.x && lampIdx < u.info.z) {
      let l = localLights.items[lampIdx];
      // Select streetlamps (downward cone with cosOuter around -0.05) and warm static lamps; exclude car headlights/hazards.
      let isStreetLamp = l.dirCone.y < -0.9 && l.dirCone.w > -0.5 && l.dirCone.w < 0.25 && l.shape.y < 0.25;
      let isWarmStatic = l.dirCone.w < -1.5 && l.posRange.w <= 0.0005 && l.colSpot.g >= l.colSpot.r * 0.32;
      if (isStreetLamp || isWarmStatic) {
        let lampCenter = l.posRange.xyz + vec3f(0.0, select(0.5, 1.35, isStreetLamp), 0.0);
        let lampRel = lampCenter - u.eye;
        let lampDistZ = dot(lampRel, u.forward);
        if (lampDistZ > 6.0 && lampDistZ < 540.0) {
          let lampWorldXZ = vec2i(floor((lampCenter.xz + vec2f(g.fog.w, g.fogTint.a)) * 0.1));
          let h0 = lampHash(lampWorldXZ, mothSlot);
          let h1 = lampHash(lampWorldXZ + vec2i(17, 31), mothSlot + 13u);
          let orbitR = 1.8 + h0.x * 6.5;
          let dirSign = select(-1.0, 1.0, h0.y > 0.5);
          let omega = (1.8 + h0.z * 2.4) * dirSign;
          let ang = t * omega + h0.w * 6.2831853;
          let wobble = sin(t * (5.2 + h1.x * 3.8) + h1.y * 6.2831853);
          let rNow = orbitR * (0.78 + 0.28 * wobble);
          let bobY = sin(t * (2.6 + h1.z * 2.1) + h0.w * 9.0) * (1.2 + h1.x * 1.9) - 0.6 * h1.y;
          let off = vec3f(cos(ang) * rNow, bobY, sin(ang) * rNow);
          relCenter = lampRel + off;
          let distZ = dot(relCenter, u.forward);
          if (distZ > 5.0 && distZ < 560.0) {
            let fwd = normalize(vec3f(-sin(ang) * dirSign, cos(t * 2.6 + h0.w * 9.0) * 0.25, cos(ang) * dirSign));
            let side = normalize(cross(vec3f(0.0, 1.0, 0.0), fwd) + vec3f(0.001, 0.0, 0.0));
            let localUp = cross(fwd, side);
            let flapFreq = 22.0 + h1.w * 12.0;
            let flap = sin(t * flapFreq + h0.w * 20.0) * 1.05;
            let wv = wingVertex(vIdx);
            let pxWorld = (2.0 * distZ * u.tanHalf) / max(u.res.y, 1.0);
            let span = clamp(0.55 + h1.x * 0.34, pxWorld * 2.8, 1.55);
            let chord = span * 0.80;
            let wingDir = side * (wv.x * cos(flap)) + localUp * sin(flap);
            vertRel = relCenter + fwd * (wv.y * chord) + wingDir * (wv.z * span);
            uv = vec2f(wv.z, wv.y);
            let lampPeak = max(l.colSpot.r, max(l.colSpot.g, l.colSpot.b));
            let lampTint = l.colSpot.rgb / max(lampPeak, 0.05);
            let closeness = 1.0 / (1.0 + dot(off, off) * 0.018);
            let distFade = smoothstep(5.0, 14.0, distZ) * (1.0 - smoothstep(340.0, 540.0, distZ));
            color = mix(vec3f(1.0, 0.88, 0.50), lampTint, 0.55) * (1.35 + 1.85 * closeness);
            alpha = (0.80 + 0.18 * closeness) * nightGate * distFade;
            fadeDist = 1.6;
            seedVal = h0.w;
            auxVal = wv.z;
            keep = alpha > 0.01;
          }
        }
      }
    }
  } else if (classId == 2u) {
    // ── Class 2: Micro ambient wildlife (butterflies & sunlit alley gnats) ──
    let dayGate = smoothstep(0.14, 0.38, u.day) * (1.0 - smoothstep(0.15, 0.48, rain));
    let altGate = 1.0 - smoothstep(140.0, 280.0, u.leafPhase.w);
    if (dayGate * altGate > 0.01) {
      let h0 = hash4(inst, 41u);
      let h1 = hash4(inst, 59u);
      let isButterfly = h1.w > 0.70;
      let fracP = fract(h0.xyz - u.insectPhase.xyz);
      let boxFade = boxEdgeFade(fracP);
      let baseRel = (fracP - vec3f(0.5)) * INSECT_BOX;
      let ph = h0.w * 6.2831853;
      let loopR = select(3.5 + h1.x * 5.5, 9.0 + h1.x * 14.0, isButterfly);
      let omega = select(1.4 + h1.y * 1.8, 0.45 + h1.y * 0.55, isButterfly) * select(-1.0, 1.0, h1.z > 0.5);
      let ang = t * omega + ph;
      let drift = vec3f(
        cos(ang) * loopR + sin(ang * 2.1) * loopR * 0.25,
        sin(t * select(2.8, 1.6, isButterfly) + ph * 1.7) * select(2.2, 4.2, isButterfly),
        sin(ang) * loopR + cos(ang * 1.7) * loopR * 0.25,
      );
      relCenter = baseRel + drift;
      let anchorPos = u.eye + relCenter;
      let aboveSea = smoothstep(u.insectPhase.w + 2.0, u.insectPhase.w + 10.0, anchorPos.y);
      let distZ = dot(relCenter, u.forward);
      if (distZ > 12.0 && distZ < 240.0 && boxFade > 0.01 && aboveSea > 0.01) {
        let vel = vec3f(
          -sin(ang) * omega * loopR + cos(ang * 2.1) * omega * 2.1 * loopR * 0.25,
          cos(t * select(2.8, 1.6, isButterfly) + ph * 1.7) * 1.2,
          cos(ang) * omega * loopR - sin(ang * 1.7) * omega * 1.7 * loopR * 0.25,
        );
        let fwd = normalize(vel + vec3f(0.001, 0.0, 0.0));
        let side = normalize(cross(vec3f(0.0, 1.0, 0.0), fwd) + vec3f(0.001, 0.0, 0.0));
        let localUp = cross(fwd, side);
        let flapFreq = select(26.0 + h1.y * 10.0, 7.5 + h1.y * 4.0, isButterfly);
        let flap = sin(t * flapFreq + ph * 4.0) * select(0.95, 1.18, isButterfly);
        let wv = wingVertex(vIdx);
        let pxWorld = (2.0 * distZ * u.tanHalf) / max(u.res.y, 1.0);
        let rawSpan = select(0.18 + h1.x * 0.14, 0.52 + h1.x * 0.36, isButterfly);
        let span = clamp(rawSpan, pxWorld * 1.25, 1.3);
        let chord = span * select(0.55, 0.85, isButterfly);
        let wingDir = side * (wv.x * cos(flap)) + localUp * sin(flap);
        vertRel = relCenter + fwd * (wv.y * chord) + wingDir * (wv.z * span);
        uv = vec2f(wv.z, wv.y);
        let sunVis = sampleAirSun(anchorPos);
        let light = u.fillCol.rgb * 0.85 + u.sunCol.rgb * (0.20 + 0.85 * sunVis);
        var tint = vec3f(0.92, 0.88, 0.72);
        if (isButterfly) {
          let species = fract(h1.z * 3.0);
          let monarch = vec3f(0.95, 0.42, 0.07);
          let lemon = vec3f(0.96, 0.86, 0.36);
          let cabbage = vec3f(0.96, 0.94, 0.86);
          tint = select(mix(monarch, lemon, step(0.35, species)), cabbage, species > 0.68);
        }
        let distFade = smoothstep(12.0, 26.0, distZ) * (1.0 - smoothstep(145.0, 235.0, distZ));
        color = tint * light;
        alpha = select(0.42, 0.88, isButterfly) * dayGate * altGate * boxFade * distFade * aboveSea;
        fadeDist = 2.0;
        seedVal = h0.w;
        auxVal = wv.z;
        keep = alpha > 0.01;
      }
    }
  } else if (classId == 3u) {
    // ── Class 3: High-altitude coastal seagulls (2-triangle wing flap + thermal wheeling) ──
    let dayGate = smoothstep(0.05, 0.24, u.day) * (1.0 - smoothstep(0.35, 0.82, rain));
    if (dayGate > 0.01) {
      let h0 = hash4(inst, 73u);
      let h1 = hash4(inst, 97u);
      let fracXZ = fract(h0.xz - u.birdPhase.xz);
      let boxFade = boxEdgeFadeXZ(fracXZ);
      let baseXZ = (fracXZ - vec2f(0.5)) * BIRD_BOX.xz;
      let ph = h0.w * 6.2831853;
      let orbitR = 75.0 + h1.x * 165.0;
      let dirSign = select(-1.0, 1.0, h1.y > 0.5);
      let omega = (0.14 + h1.z * 0.14) * dirSign;
      let ang = t * omega + ph;
      // Wheel cleanly high overhead above both Bay water and hillside rooftops (never close-up near lens).
      let floorY = max(max(u.insectPhase.w + 140.0, u.dustPhase.w + 135.0), u.eye.y + 60.0);
      let birdAnchorY = floorY + h0.y * BIRD_BOX.y + sin(ang * 0.5) * 14.0;
      relCenter = vec3f(baseXZ.x + cos(ang) * orbitR, birdAnchorY - u.eye.y, baseXZ.y + sin(ang) * orbitR);
      let distZ = dot(relCenter, u.forward);
      if (distZ > 180.0 && distZ < 1750.0 && boxFade > 0.01) {
        let fwd = normalize(vec3f(-sin(ang) * dirSign, cos(ang * 0.5) * 0.06, cos(ang) * dirSign));
        let flatSide = normalize(cross(vec3f(0.0, 1.0, 0.0), fwd) + vec3f(0.001, 0.0, 0.0));
        let bank = dirSign * (0.20 + 0.18 * h1.x);
        let side = flatSide * cos(bank) + vec3f(0.0, 1.0, 0.0) * sin(bank);
        let localUp = cross(fwd, side);
        // Alternate calm thermal glide (slight gull dihedral) with steady 2.2-3.0 Hz wingbeats.
        let glideWave = smoothstep(0.15, 0.65, sin(t * (0.38 + h1.w * 0.25) + ph * 2.0));
        let beat = sin(t * (14.5 + h1.z * 4.5) + ph * 5.0) * 0.58 * glideWave;
        let flap = 0.14 + beat;
        let wv = wingVertex(vIdx);
        let pxWorld = (2.0 * distZ * u.tanHalf) / max(u.res.y, 1.0);
        // Cap on-screen half-wingspan to 14 px (<= 28 px full wingspan) so gulls stay graceful silhouettes, never near shards.
        let span = min(4.8 + h1.w * 2.2, pxWorld * 14.0);
        let chord = span * 0.25;
        let wingDir = side * (wv.x * cos(flap)) + localUp * sin(flap);
        vertRel = relCenter + fwd * (wv.y * chord) + wingDir * (wv.z * span);
        uv = vec2f(wv.z, wv.y);
        let viewFromBelow = smoothstep(-0.25, 0.35, dot(normalize(relCenter), localUp));
        let upperCol = vec3f(0.95, 0.96, 0.99) * (u.sunCol.rgb * 0.85 + u.fillCol.rgb * 0.70);
        // Soft dove-grey underside with darker wingtips so gulls read as coastal seabirds against blue sky or clouds.
        let underCol = vec3f(0.56, 0.60, 0.66) * (u.fillCol.rgb * 0.90 + u.sunCol.rgb * 0.32);
        let tipShade = mix(1.0, 0.36, smoothstep(0.62, 1.0, wv.z));
        let distFade = smoothstep(180.0, 320.0, distZ) * (1.0 - smoothstep(1150.0, 1720.0, distZ));
        let hazeT = smoothstep(420.0, 1650.0, distZ) * (0.38 + 0.38 * fog + 0.22 * cloud);
        let skyFogCol = select(u.fillCol.rgb * 1.15, g.skyHorizon.rgb * 0.92, u.sunCol.w > 0.5);
        color = mix(mix(upperCol, underCol, viewFromBelow) * tipShade, skyFogCol, clamp(hazeT, 0.0, 0.68));
        alpha = 0.92 * dayGate * boxFade * distFade * u.birdPhase.w;
        fadeDist = 18.0;
        seedVal = h0.w;
        auxVal = wv.z;
        keep = alpha > 0.01;
      }
    }
  } else if (classId == 4u) {
    // ── Class 4: Wind-blown leaves & blossom petals (land-only, realistic 3-6 cm scale) ──
    let altGate = 1.0 - smoothstep(160.0, 300.0, u.leafPhase.w);
    let landGate = smoothstep(u.insectPhase.w + 4.0, u.insectPhase.w + 18.0, u.dustPhase.w);
    if (altGate * landGate > 0.01) {
      let h0 = hash4(inst, 131u);
      let h1 = hash4(inst, 157u);
      // Scale visible density gently with wind & weather so calm days stay spacious and breezy days feel alive.
      let weatherActivity = clamp(0.42 + 0.25 * cloud + 0.35 * rain + 0.18 * fog + clamp((windSpeed - 12.0) * 0.02, 0.0, 0.3), 0.35, 1.0);
      if (h1.w <= weatherActivity) {
        let fracP = fract(h0.xyz - u.leafPhase.xyz);
        let boxFade = boxEdgeFade(fracP);
        let baseRel = (fracP - vec3f(0.5)) * LEAF_BOX;
        let ph = h0.w * 6.2831853;
        let gust = sin(t * (1.1 + h1.x * 0.9) + ph) * (2.6 + gustAmp * 5.0);
        let swirl = vec3f(
          -windDir.y * gust + cos(t * 1.7 + ph * 1.9) * 1.6,
          sin(t * (1.3 + h1.y * 0.8) + ph * 2.3) * (1.6 + gustAmp * 2.2),
          windDir.x * gust + sin(t * 1.5 + ph * 1.3) * 1.6,
        );
        relCenter = baseRel + swirl;
        let anchorPos = u.eye + relCenter;
        let aboveSea = smoothstep(u.insectPhase.w + 2.0, u.insectPhase.w + 10.0, anchorPos.y);
        let distZ = dot(relCenter, u.forward);
        if (distZ > 24.0 && distZ < 290.0 && boxFade > 0.01 && aboveSea > 0.01) {
          let spinRate = 1.8 + h1.x * 2.8 + gustAmp * 2.2;
          let rx = t * spinRate + ph;
          let ry = t * (spinRate * 0.73) + ph * 1.6;
          let rz = t * (spinRate * 0.51) + ph * 2.7;
          let cx = cos(rx); let sx = sin(rx);
          let cy = cos(ry); let sy = sin(ry);
          let cz = cos(rz); let sz = sin(rz);
          let leafRight = vec3f(cy * cz, sx * sy * cz + cx * sz, -cx * sy * cz + sx * sz);
          let leafFwd = vec3f(-cy * sz, -sx * sy * sz + cx * cz, cx * sy * sz + sx * cz);
          let leafNorm = cross(leafRight, leafFwd);
          let corner = quadCorner(vIdx);
          let isPetal = h1.z > 0.78;
          let pxWorld = (2.0 * distZ * u.tanHalf) / max(u.res.y, 1.0);
          let maxW = pxWorld * 6.5;
          let w = min(select(0.18 + h1.y * 0.14, 0.14 + h1.y * 0.10, isPetal), maxW);
          let l = min(select(0.32 + h1.x * 0.22, 0.22 + h1.x * 0.14, isPetal), maxW * 1.5);
          vertRel = relCenter + leafRight * (corner.x * w) + leafFwd * (corner.y * l);
          uv = corner;
          let sunVis = sampleAirSun(anchorPos);
          let ndl = abs(dot(leafNorm, u.sunDir));
          let backLit = pow(max(dot(normalize(relCenter), u.sunDir), 0.0), 2.5) * 0.55;
          let direct = u.sunCol.rgb * (sunVis * (0.28 + 0.72 * ndl + backLit) * u.day);
          let localL = sampleAirLocalLight(anchorPos) * (0.45 + 0.55 * duskNight);
          var albedo = vec3f(0.30, 0.34, 0.14);
          if (isPetal) {
            albedo = mix(vec3f(0.95, 0.82, 0.84), vec3f(0.98, 0.94, 0.86), h1.y);
          } else {
            let autumn = mix(vec3f(0.52, 0.26, 0.07), vec3f(0.62, 0.44, 0.11), h1.y);
            let olive = vec3f(0.24, 0.32, 0.14);
            albedo = mix(olive, autumn, smoothstep(0.22, 0.78, h1.z / 0.78));
          }
          let distFade = smoothstep(24.0, 52.0, distZ) * (1.0 - smoothstep(185.0, 285.0, distZ));
          // At night, keep leaves low near illuminated streets so unlit flecks don't drift across the dark night sky.
          let nightSkyFade = mix(1.0 - smoothstep(-6.0, 18.0, relCenter.y), 1.0, smoothstep(0.08, 0.35, u.day));
          let nightDim = clamp(0.32 + 0.68 * u.day + dot(localL, vec3f(0.35)), 0.0, 1.0);
          color = albedo * (u.fillCol.rgb * 0.78 + direct + localL);
          alpha = 0.86 * altGate * landGate * boxFade * distFade * aboveSea * nightDim * nightSkyFade;
          fadeDist = 2.0;
          seedVal = h0.w;
          auxVal = select(0.0, 1.0, isPetal);
          keep = alpha > 0.01;
        }
      }
    }
  } else if (classId == 5u) {
    // ── Class 5: Manhole / street-vent steam wisps ──
    let steamStrength = u.steamPhase.w;
    let altGate = 1.0 - smoothstep(110.0, 210.0, u.leafPhase.w);
    let landGate = smoothstep(u.insectPhase.w + 3.0, u.insectPhase.w + 14.0, u.dustPhase.w);
    let wPerVent = max(u32(u.fillCol.w), 1u);
    let ventIdx = inst / wPerVent;
    let wispSlot = inst % wPerVent;
    if (steamStrength * altGate * landGate > 0.02) {
      let hv = hash4(ventIdx, 193u);
      let hv2 = hash4(ventIdx, 211u);
      let fracXZ = fract(hv.xz - u.steamPhase.xz);
      let boxFade = boxEdgeFadeXZ(fracXZ);
      let baseXZ = (fracXZ - vec2f(0.5)) * STEAM_BOX.xz;
      let rate = 0.19 + hv2.x * 0.09;
      let age = fract(t * rate + f32(wispSlot) / f32(wPerVent) + hv.w);
      let rise = 1.2 + age * (28.0 + hv2.y * 14.0);
      let driftDist = age * age * (windSpeed * 0.85 + 6.0);
      let curl = sin(age * 5.2 + hv.w * 6.2831853 + t * 0.8) * (1.6 + age * 2.8);
      let ventBaseY = u.dustPhase.w + (hv.y - 0.5) * 6.0;
      relCenter = vec3f(
        baseXZ.x + windDir.x * driftDist - windDir.y * curl,
        (ventBaseY + rise) - u.eye.y,
        baseXZ.y + windDir.y * driftDist + windDir.x * curl,
      );
      let distZ = dot(relCenter, u.forward);
      if (distZ > 22.0 && distZ < 245.0 && boxFade > 0.01) {
        let radius = 1.4 + age * (3.8 + hv2.z * 1.8);
        let corner = quadCorner(vIdx);
        vertRel = relCenter + u.right * (corner.x * radius) + u.up * (corner.y * radius * 1.35);
        uv = corner;
        let anchorPos = u.eye + relCenter;
        let sunVis = sampleAirSun(anchorPos);
        let localL = sampleAirLocalLight(anchorPos);
        let lifeEnv = smoothstep(0.0, 0.16, age) * (1.0 - smoothstep(0.45, 1.0, age));
        let distFade = smoothstep(22.0, 48.0, distZ) * (1.0 - smoothstep(155.0, 240.0, distZ));
        let lit = u.fillCol.rgb * (0.72 + 0.38 * u.day) + u.sunCol.rgb * (0.50 * sunVis * u.day) + localL * 0.92;
        color = min(lit * vec3f(0.88, 0.91, 0.95), vec3f(1.45));
        alpha = (0.26 + 0.16 * hv2.w) * steamStrength * lifeEnv * boxFade * distFade * altGate * landGate;
        fadeDist = max(radius * 1.35, 4.0);
        seedVal = hv.w + f32(wispSlot) * 0.17;
        auxVal = age;
        keep = alpha > 0.004;
      }
    }
  }

  if (keep) {
    let clip = projectWorld(vertRel);
    if (clip.w > NEAR_Z) {
      out.pos = clip;
      out.uv = uv;
      out.colorAlpha = vec4f(color, alpha);
      out.airInfo = vec4f(f32(classId), fadeDist, seedVal, auxVal);
      out.linearZ = clip.w;
    }
  }
  return out;
}

fn wispHash(c: vec2i) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 83492791u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}

fn wispNoise(p: vec2f) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let e = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(wispHash(i), wispHash(i + vec2i(1, 0)), e.x),
    mix(wispHash(i + vec2i(0, 1)), wispHash(i + vec2i(1, 1)), e.x),
    e.y,
  );
}

struct AirShade {
  colour: vec4f,
  reactive: f32,
}

fn evalAirFs(in: VsOut) -> AirShade {
  var res = AirShade(vec4f(0.0), 0.0);
  if (in.linearZ <= NEAR_Z) { return res; }
  let maxCoord = vec2i(max(i32(u.res.x) - 1, 0), max(i32(u.res.y) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxCoord);
  let sceneD = textureLoad(depthTex, px, 0);
  let sceneLinearZ = select(FAR_Z, min(NEAR_Z / max(sceneD, 1e-7), FAR_Z), sceneD > 0.0);
  if (in.linearZ >= sceneLinearZ) { return res; }

  let classId = u32(in.airInfo.x + 0.5);
  let fadeDist = max(in.airInfo.y, 0.5);
  let softDepth = saturate((sceneLinearZ - in.linearZ) / fadeDist);
  let depthFade = softDepth * (2.0 - softDepth);

  var shape = 0.0;
  var col = in.colorAlpha.rgb;
  if (classId == 0u) {
    // Soft circular sunlit mote with crisp glowing center.
    let d2 = dot(in.uv, in.uv);
    let m = max(1.0 - d2, 0.0);
    shape = pow(m, 1.6);
  } else if (classId == 4u) {
    // Tapered leaf / petal silhouette inside unit quad.
    let ax = abs(in.uv.x);
    let ay = abs(in.uv.y);
    let edge = 1.0 - ay * ay;
    let leafMask = 1.0 - smoothstep(max(edge * 0.72, 0.05), max(edge, 0.08), ax);
    let tipMask = 1.0 - smoothstep(0.86, 1.0, ay);
    shape = leafMask * tipMask;
  } else if (classId == 5u) {
    // Curling translucent manhole steam wisp.
    let r = length(in.uv);
    let radial = pow(max(1.0 - r, 0.0), 1.45);
    let n1 = wispNoise(in.uv * 2.2 + vec2f(in.airInfo.z * 11.0, -in.airInfo.w * 2.6));
    let n2 = wispNoise(in.uv * 4.4 + vec2f(-in.airInfo.z * 7.0, -in.airInfo.w * 4.1));
    let wisp = 0.55 + 0.45 * (n1 * 0.65 + n2 * 0.35);
    shape = radial * wisp * (1.0 - smoothstep(0.35, 1.0, r));
  } else if (classId == 3u) {
    // Tapered soft-edged seagull wing silhouette (eliminates hard triangular shard corners).
    let spanT = clamp(in.uv.x, 0.0, 1.0);
    let chordT = abs(in.uv.y);
    let taper = 1.0 - 0.62 * spanT;
    let wingMask = 1.0 - smoothstep(taper * 0.55, taper, chordT);
    let tipFade = 1.0 - smoothstep(0.84, 1.0, spanT);
    shape = wingMask * tipFade;
  } else {
    // 2-triangle flapping wing (moths, butterflies/gnats).
    let spanT = clamp(in.uv.x, 0.0, 1.0);
    let chordT = abs(in.uv.y);
    let wingSoft = (1.0 - smoothstep(0.76, 1.0, spanT)) * (1.0 - smoothstep(0.76, 1.0, chordT));
    shape = 0.30 + 0.70 * wingSoft;
  }

  let outAlpha = clamp(in.colorAlpha.a * shape * depthFade, 0.0, 0.95);
  if (outAlpha > 0.002) {
    let premul = col * outAlpha;
    let luma = dot(max(premul, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
    let react = clamp(max(outAlpha * 1.25, luma / (0.35 + luma)), 0.0, 0.92);
    res = AirShade(vec4f(premul, outAlpha), react);
  }
  return res;
}

struct ReactOut {
  @location(0) colour: vec4f,
  @location(1) reactive: vec4f,
}

@fragment fn fs(in: VsOut) -> @location(0) vec4f {
  let s = evalAirFs(in);
  if (s.colour.a <= 0.002) { discard; }
  return s.colour;
}

@fragment fn fs_react(in: VsOut) -> ReactOut {
  let s = evalAirFs(in);
  if (s.colour.a <= 0.002) { discard; }
  return ReactOut(s.colour, vec4f(s.reactive, 0.0, 0.0, 1.0));
}
`
}

/** Static WGSL snapshot for Dawn/WebGPU compile checks (`engine/test/wgsl-dawn-check.mjs`). */
export const AMBIENT_AIR_WGSL = buildAmbientAirWgsl()

export interface AmbientAirFrameParams {
  readonly view: View
  readonly target: Target
  readonly dt: number
  readonly worldRate?: number
  readonly day: number
  readonly sunDir: readonly [number, number, number]
  readonly sunDirect: number
  readonly sunColor: readonly [number, number, number] | readonly [number, number, number, number]
  readonly fillColor: readonly [number, number, number] | readonly [number, number, number, number]
  readonly rain: number
  readonly cloud: number
  readonly fog: number
  readonly tier: QualityTier
  readonly phone: boolean
  readonly groundY?: number
  /** Local street grade `max(|dh/dx|, |dh/dz|)` near the eye; fades street-level steam out on steep hills. */
  readonly groundSlope?: number
  readonly seaY?: number
  readonly coastalWeight?: number
  readonly ndcJitter?: readonly [number, number]
  readonly march?: Marcher | null
  /** Explicit world-binding override for standalone GPU tests without a full `Marcher`. */
  readonly worldBindings?: {
    readonly globals: GPUBuffer
    readonly sunMap: GPUTextureView
    readonly localLights: GPUBuffer
    readonly hasSunMap?: boolean
    readonly hasLocalLights?: boolean
    readonly activeLightCount?: number
  }
  /** Optional shared 3D wind-field header `[dirX, dirZ, speedMs, gustAmp]` (#1561). */
  readonly windHeader?: readonly [number, number, number, number]
  /** Optional shared 3D wind shockwave/gust burst energy (0..2) to boost V1-2 ambient leaf surge (#1561). */
  readonly windBurst?: number
}

export interface AmbientAirClassCounts {
  dust: number
  moths: number
  insects: number
  birds: number
  leaves: number
  steam: number
  total: number
  drawCalls: number
}

export interface AmbientAirStats {
  readonly ready: boolean
  readonly airClock: number
  readonly tier: QualityTier
  readonly windX: number
  readonly windZ: number
  readonly windSpeed: number
  readonly duskNightWeight: number
  readonly counts: AmbientAirClassCounts
}

export interface AmbientAir {
  /** Pre-warms both standard and TAA-reactive render pipelines asynchronously. */
  warm(): Promise<void>
  readonly ready: boolean
  /** Overrides global ambient wind direction and base strength (zero-GC). */
  setWind(dirX: number, dirZ: number, strength: number): void
  /** Uploads the single 256-byte uniform block and selects per-class instance counts. Returns true when at least 1 class is active. */
  prepare(params: AmbientAirFrameParams): boolean
  /** Records all active classes (1 draw call per class, `firstInstance = 0`) into the active post-overlay render pass. */
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  /** Standalone draw helper (opens and closes a render pass on `to.color`, optional `reactiveView`) for tests/probes. */
  draw(
    encoder: GPUCommandEncoder,
    params: AmbientAirFrameParams,
    opts?: {
      readonly reactiveView?: GPUTextureView | null
      readonly reactiveLoadOp?: GPULoadOp
      readonly timestampWrites?: GPURenderPassTimestampWrites
    },
  ): boolean
  stats(): AmbientAirStats
  destroy(): void
}

const wrapUnit = (value: number, span: number): number => {
  const m = value % span
  return (m < 0 ? m + span : m) / span
}

/** Creates the self-contained camera-wrapped toroidal GPU ambient-life renderer (#1558). */
export async function createAmbientAir(
  device: GPUDevice,
  format: GPUTextureFormat,
  options?: { readonly defer?: boolean },
): Promise<AmbientAir> {
  const defer = Boolean(options?.defer)
  const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
  const slotStride = Math.max(CLASS_SLOT_STRIDE, device.limits?.minUniformBufferOffsetAlignment ?? CLASS_SLOT_STRIDE)

  const ownLayout = device.createBindGroupLayout({
    label: 'ambient-air-own-layout',
    entries: [
      { binding: 0, visibility: both, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 } },
    ],
  })
  const worldLayout = device.createBindGroupLayout({
    label: 'ambient-air-world-layout',
    entries: [
      { binding: 0, visibility: both, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
    ],
  })
  const layout = device.createPipelineLayout({
    label: 'ambient-air-layout',
    bindGroupLayouts: [ownLayout, worldLayout],
  })

  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
  const reactiveBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }

  let pipeline: GPURenderPipeline | null = null
  let pipelineReact: GPURenderPipeline | null = null
  let warming: Promise<void> | null = null
  let destroyed = false

  const warm = (): Promise<void> => {
    if (destroyed) return Promise.resolve()
    if (pipeline && pipelineReact) return Promise.resolve()
    return (warming ??= shader(device, 'ambient-air', buildAmbientAirWgsl()).then((module) => {
      const vertex: GPUVertexState = { module, entryPoint: 'vs' }
      return Promise.all([
        createRenderPipelineAsync(device, {
          label: 'ambient-air',
          layout,
          vertex,
          fragment: {
            module,
            entryPoint: 'fs',
            targets: [{ format, blend: { color: blend, alpha: blend } }],
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        }, { warmPhase: 'idle', minTier: 'med' }),
        createRenderPipelineAsync(device, {
          label: 'ambient-air-react',
          layout,
          vertex,
          fragment: {
            module,
            entryPoint: 'fs_react',
            targets: [
              { format, blend: { color: blend, alpha: blend } },
              { format: REACTIVE_FORMAT, blend: { color: reactiveBlend, alpha: reactiveBlend } },
            ],
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        }, { warmPhase: 'idle', minTier: 'med' }),
      ])
    }).then(
      ([p, pr]) => {
        if (!destroyed) {
          pipeline = p
          pipelineReact = pr
        }
      },
      (err) => {
        warming = null
        console.error('ambient-air pipeline failed', err)
      },
    ))
  }
  if (!defer) await warm()

  const uniforms = device.createBuffer({
    label: 'ambient-air-uniforms',
    size: UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  // Immutable 6-index buffer ([0,1,2, 0,2,3]) shared by both quads and 2-triangle wings (4 VS calls per instance).
  const quadIndices = new Uint16Array(new ArrayBuffer(12))
  quadIndices.set([0, 1, 2, 0, 2, 3])
  const indexBuf = device.createBuffer({
    label: 'ambient-air-indices',
    size: 16,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(indexBuf, 0, quadIndices)

  // Immutable per-class slot buffer written once at initialization (zero per-frame class switching uploads).
  const classSlotBytes = new Uint32Array(new ArrayBuffer(AMBIENT_CLASS_COUNT * slotStride))
  for (let c = 0; c < AMBIENT_CLASS_COUNT; c++) classSlotBytes[(c * slotStride) >>> 2] = c
  const classSlots = device.createBuffer({
    label: 'ambient-air-class-slots',
    size: classSlotBytes.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(classSlots, 0, classSlotBytes)

  // Fallback dummy world bindings when no Marcher or explicit world bindings are provided.
  const dummyGlobals = device.createBuffer({ label: 'ambient-air-dummy-globals', size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummySunTex = device.createTexture({ label: 'ambient-air-dummy-sun', size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummySunView = dummySunTex.createView({ dimension: '2d-array' })
  const dummyLights = device.createBuffer({ label: 'ambient-air-dummy-lights', size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const fallbackWorldGroup = device.createBindGroup({
    label: 'ambient-air-world-fallback',
    layout: worldLayout,
    entries: [
      { binding: 0, resource: { buffer: dummyGlobals } },
      { binding: 1, resource: dummySunView },
      { binding: 2, resource: { buffer: dummyLights } },
    ],
  })

  // Cached bind groups (rebuilt only when texture/buffer identity changes -> zero steady-state allocations).
  let cachedDepth: GPUTextureView | null = null
  let cachedOwnGroup: GPUBindGroup | null = null
  const ownGroupFor = (depth: GPUTextureView): GPUBindGroup => {
    if (cachedDepth !== depth || !cachedOwnGroup) {
      cachedDepth = depth
      cachedOwnGroup = device.createBindGroup({
        label: 'ambient-air-own',
        layout: ownLayout,
        entries: [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: depth },
          { binding: 2, resource: { buffer: classSlots, size: 16 } },
        ],
      })
    }
    return cachedOwnGroup
  }

  let cachedGlobals: GPUBuffer | null = null
  let cachedSunMap: GPUTextureView | null = null
  let cachedLights: GPUBuffer | null = null
  let cachedWorldGroup: GPUBindGroup | null = null
  const worldGroupFor = (
    globalsBuf: GPUBuffer | null,
    sunMapView: GPUTextureView | null,
    lightsBuf: GPUBuffer | null,
  ): GPUBindGroup => {
    if (!globalsBuf || !sunMapView || !lightsBuf) return fallbackWorldGroup
    if (cachedGlobals !== globalsBuf || cachedSunMap !== sunMapView || cachedLights !== lightsBuf || !cachedWorldGroup) {
      cachedGlobals = globalsBuf
      cachedSunMap = sunMapView
      cachedLights = lightsBuf
      cachedWorldGroup = device.createBindGroup({
        label: 'ambient-air-world',
        layout: worldLayout,
        entries: [
          { binding: 0, resource: { buffer: globalsBuf } },
          { binding: 1, resource: sunMapView },
          { binding: 2, resource: { buffer: lightsBuf } },
        ],
      })
    }
    return cachedWorldGroup
  }

  // Pre-allocated uniform & scratch state (zero per-frame allocations).
  const uBuf = new ArrayBuffer(UNIFORM_BYTES)
  const uF32 = new Float32Array(uBuf)
  const uU32 = new Uint32Array(uBuf)
  const classCounts = new Uint32Array(AMBIENT_CLASS_COUNT)
  const dynamicOffsetScratch: [number] = [0]

  // Reusable standalone render-pass descriptors for `draw()`.
  const passColorSingle: [GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' },
  ]
  const passColorReact: [GPURenderPassColorAttachment, GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' },
    { view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store', clearValue: [0, 0, 0, 0] },
  ]
  const passDescScratch: GPURenderPassDescriptor = {
    label: 'ambient-air',
    colorAttachments: passColorSingle,
  }

  // Continuous f64 simulation state (immune to SF 664k-cell precision loss).
  let airClock = 0
  let windBaseX = 0.86
  let windBaseZ = 0.50
  let windStrength = 1.0
  let windCurX = 0.86
  let windCurZ = 0.50
  let windCurSpeed = 12.0
  let windTravelX = 0
  let windTravelZ = 0
  let leafDropY = 0
  let dustDriftY = 0
  let lastTier: QualityTier = 'high'
  let lastDuskNight = 0
  let preparedOwnGroup: GPUBindGroup | null = null
  let preparedWorldGroup: GPUBindGroup | null = null
  let preparedTotal = 0
  let preparedDraws = 0

  const statsCounts: AmbientAirClassCounts = {
    dust: 0,
    moths: 0,
    insects: 0,
    birds: 0,
    leaves: 0,
    steam: 0,
    total: 0,
    drawCalls: 0,
  }
  const statsOut: AmbientAirStats = {
    get ready() { return Boolean(pipeline && pipelineReact) },
    get airClock() { return airClock },
    get tier() { return lastTier },
    get windX() { return windCurX },
    get windZ() { return windCurZ },
    get windSpeed() { return windCurSpeed },
    get duskNightWeight() { return lastDuskNight },
    counts: statsCounts,
  }

  const prepare = (params: AmbientAirFrameParams): boolean => {
    if (destroyed || !pipeline || !pipelineReact) {
      preparedTotal = 0
      preparedDraws = 0
      return false
    }

    const rawDt = Number.isFinite(params.dt) ? Math.max(0, Math.min(params.dt, 0.1)) : 0
    const rate = params.worldRate !== undefined ? Math.max(0, params.worldRate) : 1
    const stepDt = rawDt * rate
    airClock = (airClock + stepDt) % 3600.0

    const rain = Math.max(0, Math.min(1, params.rain))
    const cloud = Math.max(0, Math.min(1, params.cloud))
    const fog = Math.max(0, Math.min(1, params.fog))
    const day = Math.max(0, Math.min(1, params.day))
    const sunDirect = Math.max(0, Math.min(1, params.sunDirect))
    // Dusk/night activation: 0 in full day (day >= 0.45), smoothly rising across dusk to 1 at night.
    const duskRamp = Math.max(0, Math.min(1, (0.45 - day) / 0.35))
    const duskNight = Math.max(nightWeight(day), duskRamp * duskRamp * (3 - 2 * duskRamp))
    lastDuskNight = duskNight

    // Gentle wind veer + weather-driven gusting (coherent with shared 3D wind field & grass.ts, #1561).
    const veer = Math.sin(airClock * 0.068) * 0.18
    const cv = Math.cos(veer)
    const sv = Math.sin(veer)
    const wh = params.windHeader
    const bx = wh ? wh[0] : windBaseX
    const bz = wh ? wh[1] : windBaseZ
    const burst = Math.max(0, Math.min(2, params.windBurst ?? 0))
    windCurX = bx * cv - bz * sv
    windCurZ = bx * sv + bz * cv
    const baseFromField = wh ? Math.max(4, wh[2] * 2.2) : (11.0 + 10.0 * cloud + 8.0 * fog + 16.0 * rain)
    windCurSpeed = (baseFromField + burst * 28.0) * windStrength
    const gustBase = wh ? wh[3] : (0.30 + 0.35 * cloud + 0.25 * fog + 0.55 * rain)
    const gustAmp = Math.min(1.6, (gustBase + burst * 0.65) * windStrength)

    if (stepDt > 0) {
      windTravelX += windCurX * windCurSpeed * stepDt
      windTravelZ += windCurZ * windCurSpeed * stepDt
      leafDropY += (3.0 + 1.8 * rain) * stepDt
      dustDriftY += 0.35 * stepDt
    }

    const v = params.view
    const ex = v.eye[0], ey = v.eye[1], ez = v.eye[2]
    const ancX = Math.floor(ex / 64) * 64
    const ancY = Math.floor(ey / 64) * 64
    const ancZ = Math.floor(ez / 64) * 64
    const relEyeX = ex - ancX
    const relEyeY = ey - ancY
    const relEyeZ = ez - ancZ

    const seaY = params.seaY ?? 0
    const hasGround = params.groundY !== undefined && Number.isFinite(params.groundY)
    const groundY = hasGround ? params.groundY! : seaY
    const eyeAboveGround = hasGround ? Math.max(0, ey - groundY) : Math.max(0, ey - seaY)
    const groundAboveSea = hasGround ? groundY - seaY : 0
    const slope = params.groundSlope !== undefined && Number.isFinite(params.groundSlope) ? Math.max(0, params.groundSlope) : 0
    const flatGate = slope <= 0.05 ? 1 : slope >= 0.14 ? 0 : (0.14 - slope) / 0.09
    const coastalWeight = params.coastalWeight !== undefined ? Math.max(0.25, Math.min(1, params.coastalWeight)) : 1.0

    // Steam rises strictly in cool/damp air (dusk, night, fog, rain, overcast) and stays 0 on clear sunny midday streets or steep grades.
    const steamStrength = Math.min(1, 0.52 * duskNight + 0.36 * fog + 0.28 * rain + 0.08 * cloud) * flatGate

    const budget = ambientAirBudgetFor(params.tier, params.phone)
    lastTier = params.tier

    const wb = params.worldBindings
    const m = params.march
    const globalsBuf = wb?.globals ?? m?.globals ?? null
    const sunMapView = wb?.sunMap ?? m?.sun.all ?? null
    const lightsBuf = wb?.localLights ?? m?.localLights.buffer ?? null
    const hasWorld = globalsBuf !== null && sunMapView !== null && lightsBuf !== null
    const useSunMap = hasWorld && (wb ? (wb.hasSunMap ?? true) : Boolean(m?.maps))
    const hasLocalLights = hasWorld && (wb ? (wb.hasLocalLights ?? true) : true)
    const activeLightCount = wb?.activeLightCount ?? m?.localLights.count ?? 0

    // Per-class dynamic instance counts (0 => draw call completely skipped).
    const dustCount = day > 0.06 && sunDirect > 0.04 && rain < 0.65 && groundAboveSea > 2.0 ? budget.dust : 0
    const lampSlots = hasLocalLights && duskNight > 0.02 && rain < 0.92 && activeLightCount > 0
      ? Math.min(budget.maxLampSlots, activeLightCount)
      : 0
    const mothCount = lampSlots * budget.mothsPerLamp
    const insectCount = day > 0.14 && rain < 0.48 && eyeAboveGround < 280 && groundAboveSea > 4.0 ? budget.insects : 0
    const birdCount = day > 0.05 && rain < 0.82 ? Math.max(1, Math.round(budget.birds * coastalWeight)) : 0
    const leafCount = eyeAboveGround < 300 && groundAboveSea > 4.0 ? budget.leaves : 0
    const steamCount = eyeAboveGround < 210 && groundAboveSea > 3.0 && steamStrength > 0.02
      ? budget.steamVents * budget.wispsPerVent
      : 0

    classCounts[AMBIENT_CLASS_DUST] = dustCount
    classCounts[AMBIENT_CLASS_MOTHS] = mothCount
    classCounts[AMBIENT_CLASS_INSECTS] = insectCount
    classCounts[AMBIENT_CLASS_BIRDS] = birdCount
    classCounts[AMBIENT_CLASS_LEAVES] = leafCount
    classCounts[AMBIENT_CLASS_STEAM] = steamCount

    let total = 0
    let draws = 0
    for (let c = 0; c < AMBIENT_CLASS_COUNT; c++) {
      const n = classCounts[c]
      if (n > 0) {
        total += n
        draws++
      }
    }
    statsCounts.dust = dustCount
    statsCounts.moths = mothCount
    statsCounts.insects = insectCount
    statsCounts.birds = birdCount
    statsCounts.leaves = leafCount
    statsCounts.steam = steamCount
    statsCounts.total = total
    statsCounts.drawCalls = draws
    preparedTotal = total
    preparedDraws = draws

    if (total === 0) return false

    const aspect = params.target.size[0] / Math.max(1, params.target.size[1])
    const jitter = params.ndcJitter

    // Pack 256-byte uniform struct with zero heap allocations.
    uF32[0] = relEyeX; uF32[1] = relEyeY; uF32[2] = relEyeZ; uF32[3] = v.tanHalf
    uF32[4] = v.right[0]; uF32[5] = v.right[1]; uF32[6] = v.right[2]; uF32[7] = aspect
    uF32[8] = v.up[0]; uF32[9] = v.up[1]; uF32[10] = v.up[2]; uF32[11] = airClock
    uF32[12] = v.forward[0]; uF32[13] = v.forward[1]; uF32[14] = v.forward[2]; uF32[15] = day

    uF32[16] = params.sunDir[0]; uF32[17] = params.sunDir[1]; uF32[18] = params.sunDir[2]; uF32[19] = sunDirect
    uF32[20] = windCurX; uF32[21] = windCurZ; uF32[22] = windCurSpeed; uF32[23] = gustAmp
    uF32[24] = rain; uF32[25] = cloud; uF32[26] = fog; uF32[27] = duskNight
    uF32[28] = params.target.size[0]; uF32[29] = params.target.size[1]
    uF32[30] = jitter ? jitter[0] : 0; uF32[31] = jitter ? jitter[1] : 0

    // f64 camera-wrapped toroidal phases (zero f32 precision drift at SF 664k-cell coordinates).
    uF32[32] = wrapUnit(ex - windTravelX * 0.22, DUST_SPAN[0])
    uF32[33] = wrapUnit(ey - dustDriftY, DUST_SPAN[1])
    uF32[34] = wrapUnit(ez - windTravelZ * 0.22, DUST_SPAN[2])
    uF32[35] = groundY - ancY

    uF32[36] = wrapUnit(ex - windTravelX * 0.10, INSECT_SPAN[0])
    uF32[37] = wrapUnit(ey, INSECT_SPAN[1])
    uF32[38] = wrapUnit(ez - windTravelZ * 0.10, INSECT_SPAN[2])
    uF32[39] = seaY - ancY

    uF32[40] = wrapUnit(ex - windTravelX * 0.35, BIRD_SPAN[0])
    uF32[41] = 0
    uF32[42] = wrapUnit(ez - windTravelZ * 0.35, BIRD_SPAN[2])
    uF32[43] = coastalWeight

    uF32[44] = wrapUnit(ex - windTravelX, LEAF_SPAN[0])
    uF32[45] = wrapUnit(ey + leafDropY, LEAF_SPAN[1])
    uF32[46] = wrapUnit(ez - windTravelZ, LEAF_SPAN[2])
    uF32[47] = eyeAboveGround

    uF32[48] = wrapUnit(ex, STEAM_SPAN[0])
    uF32[49] = 0
    uF32[50] = wrapUnit(ez, STEAM_SPAN[2])
    uF32[51] = steamStrength

    uF32[52] = params.sunColor[0]; uF32[53] = params.sunColor[1]; uF32[54] = params.sunColor[2]; uF32[55] = hasWorld ? 1 : 0
    uF32[56] = params.fillColor[0]; uF32[57] = params.fillColor[1]; uF32[58] = params.fillColor[2]; uF32[59] = budget.wispsPerVent

    uU32[60] = (useSunMap ? 1 : 0) | (hasLocalLights ? 2 : 0)
    uU32[61] = budget.mothsPerLamp
    uU32[62] = lampSlots
    uU32[63] = 0

    device.queue.writeBuffer(uniforms, 0, uBuf)
    preparedOwnGroup = ownGroupFor(params.target.depth)
    preparedWorldGroup = worldGroupFor(globalsBuf, sunMapView, lightsBuf)
    return true
  }

  const record = (pass: GPURenderPassEncoder, withReactive = false): void => {
    if (destroyed || preparedTotal === 0 || !preparedOwnGroup || !preparedWorldGroup) return
    const activePipe = withReactive ? pipelineReact : pipeline
    if (!activePipe) return
    pass.setPipeline(activePipe)
    pass.setIndexBuffer(indexBuf, 'uint16')
    pass.setBindGroup(1, preparedWorldGroup)
    for (let c = 0; c < AMBIENT_CLASS_COUNT; c++) {
      const count = classCounts[c]
      if (count === 0) continue
      dynamicOffsetScratch[0] = c * slotStride
      pass.setBindGroup(0, preparedOwnGroup, dynamicOffsetScratch)
      pass.drawIndexed(6, count, 0, 0, 0)
    }
  }

  const draw: AmbientAir['draw'] = (encoder, params, opts) => {
    if (!prepare(params)) return false
    const withReactive = Boolean(opts?.reactiveView)
    if (withReactive && opts?.reactiveView) {
      passColorReact[0].view = params.target.color
      passColorReact[1].view = opts.reactiveView
      passColorReact[1].loadOp = opts.reactiveLoadOp ?? 'load'
      passDescScratch.colorAttachments = passColorReact
    } else {
      passColorSingle[0].view = params.target.color
      passDescScratch.colorAttachments = passColorSingle
    }
    passDescScratch.timestampWrites = opts?.timestampWrites
    const pass = encoder.beginRenderPass(passDescScratch)
    pass.setViewport(0, 0, params.target.size[0], params.target.size[1], 0, 1)
    pass.setScissorRect(0, 0, params.target.size[0], params.target.size[1])
    record(pass, withReactive)
    pass.end()
    passDescScratch.timestampWrites = undefined
    return preparedDraws > 0
  }

  // The fallback world group and no instances; the depth is sampled, so the passes have no depth attachment.
  registerWarmDraw(device, 'ambientAir', (ctx) => {
    if (destroyed || !pipeline || !pipelineReact) return false
    const own = warmupGroup(ctx, ownLayout, { buffer: uniforms }, ctx.depthView, { buffer: classSlots, size: 16 })
    for (const [pipe, views] of [[pipeline, [ctx.colorView]], [pipelineReact, [ctx.colorView, ctx.reactiveView]]] as const) {
      const pass = ctx.encoder.beginRenderPass({ label: 'warmup-ambient-air', colorAttachments: views.map((view) => ({ view, loadOp: 'load' as const, storeOp: 'store' as const })) })
      pass.setPipeline(pipe)
      pass.setIndexBuffer(indexBuf, 'uint16')
      pass.setBindGroup(0, own, [0])
      pass.setBindGroup(1, fallbackWorldGroup)
      pass.drawIndexed(6, 0)
      pass.end()
    }
    return true
  })

  return {
    warm,
    get ready() { return Boolean(pipeline && pipelineReact) },
    setWind(dirX, dirZ, strength) {
      const len = Math.hypot(dirX, dirZ)
      if (len > 1e-4) {
        windBaseX = dirX / len
        windBaseZ = dirZ / len
      }
      if (Number.isFinite(strength)) windStrength = Math.max(0.1, Math.min(3.0, strength))
    },
    prepare,
    record,
    draw,
    stats: () => statsOut,
    destroy() {
      if (destroyed) return
      destroyed = true
      pipeline = null
      pipelineReact = null
      cachedOwnGroup = null
      cachedWorldGroup = null
      cachedDepth = null
      cachedGlobals = null
      cachedSunMap = null
      cachedLights = null
      uniforms.destroy()
      indexBuf.destroy()
      classSlots.destroy()
      dummyGlobals.destroy()
      dummySunTex.destroy()
      dummyLights.destroy()
    },
  }
}
