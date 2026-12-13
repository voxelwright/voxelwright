// Shared WGSL + CPU constants and helpers for the camera-centered 3D wind & shockwave compute field (#1561).
//
// Pure TypeScript (zero WebGPU/DOM dependency) so wind-field.ts, march-trace.ts, march-shade.ts,
// grass.ts, catenary-wires.ts, ambient-air.ts, and automated tests share one source of truth.
//
// Coordinate units:
//   - World space is 10 cm cells (1 m = 10 cells).
//   - The 32 x 16 x 32 3D texture covers 80 m x 32 m x 80 m (800 x 320 x 800 cells) around the camera:
//       * Horizontal cell size: 25 cells (2.5 m)
//       * Vertical cell size:   20 cells (2.0 m)
//   - Texture format: `rgba16float`:
//       * rgb: wind velocity vector in m/s (clamped to [-35, 35] m/s)
//       * a:   turbulence / gust + shockwave energy scalar in [0, 4]
//   - Grid origin snaps to whole grid cells in f64 on the CPU; shader reads anchor-relative origin so
//     San Francisco coordinates (~516,000, ~664,000 cells) never suffer f32 cancellation.

export const WIND_GRID_X = 32
export const WIND_GRID_Y = 16
export const WIND_GRID_Z = 32

/** Cell spacing of the 3D wind grid in 10 cm world cells (2.5 m horizontal, 2.0 m vertical). */
export const WIND_CELL_XZ = 25
export const WIND_CELL_Y = 20

/** Total world span of the 3D wind volume in 10 cm cells (80 m x 32 m x 80 m). */
export const WIND_SPAN_XZ = WIND_GRID_X * WIND_CELL_XZ // 800 cells = 80 m
export const WIND_SPAN_Y = WIND_GRID_Y * WIND_CELL_Y   // 320 cells = 32 m

/** Maximum vehicle slipstream wake emitters uploaded per frame. */
export const MAX_WIND_VEHICLES = 16
/** Maximum active explosion/combat pressure-wave emitters uploaded per frame. */
export const MAX_WIND_SHOCKWAVES = 8

/** Maximum allowed horizontal/vertical ray-warp displacement inside L0 foliage bricks (in 10 cm cells). */
export const FOLIAGE_WARP_MAX_XZ = 0.85
export const FOLIAGE_WARP_MAX_Y = 0.38
/** Maximum distance from camera (cells, 10 cm) where L0 foliage ray-warp runs (75 m). */
export const FOLIAGE_WARP_MAX_DIST = 750.0
/** Minimum wind speed clamp (m/s) written into the 3D wind volume so NaN/Inf/blow-up is impossible. */
export const WIND_MAX_SPEED_MS = 35.0
/** Wrap period in cells (2048 cells = 204.8 m) for f32-safe world-space wind noise at SF coordinates. */
export const WIND_PHASE_WRAP = 2048

/** Uniform buffer byte size for `WindSampleUniforms` shared by consumers (march-trace, grass, wires, banners). */
export const WIND_SAMPLE_UNIFORM_BYTES = 80 // 5 x vec4f

/**
 * Compute-update uniform buffer byte size:
 *   header (6 x vec4f = 96 B)
 *   + vehicles (16 x 2 x vec4f = 512 B)
 *   + shocks   (8  x 2 x vec4f = 256 B)
 *   = 864 B (16-byte aligned).
 */
export const WIND_UPDATE_UNIFORM_BYTES = 96 + MAX_WIND_VEHICLES * 32 + MAX_WIND_SHOCKWAVES * 32

/** Shared `WindSampleU` WGSL struct and trilinear sampling helper bound by march-trace, grass, and catenary-wires. */
export const WIND_SAMPLE_STRUCT_WGSL = /* wgsl */ `
struct WindSampleU {
  // xyz: wind grid min corner relative to the consumer's anchor (10 cm cells), w: enabled (0 or 1)
  originAnchor: vec4f,
  // xyz: inverse span (1 / 800, 1 / 320, 1 / 800), w: time seconds (world clock)
  invSpanTime: vec4f,
  // xy: base wind unit dir XZ, z: base wind speed (m/s), w: gust intensity (0..2)
  baseWind: vec4f,
  // x: foliage warp scale (0 on Mobile/Low, 1 on Desktop/Deck High), y: maxDist cells, z: prevTime, w: groundRelY
  foliageParams: vec4f,
  // xyz: wind grid origin world-wrapped phase mod 2048 (cells), w: burstEnergy (0..2)
  phaseBurst: vec4f,
}
`

/** Generates WGSL bindings for sampling the 3D wind field at `(group, startBinding .. startBinding + 2)`. */
export function windFieldBindings(group: number, startBinding: number): string {
  return /* wgsl */ `
${WIND_SAMPLE_STRUCT_WGSL}
@group(${group}) @binding(${startBinding}) var<uniform> windU: WindSampleU;
@group(${group}) @binding(${startBinding + 1}) var windTex3d: texture_3d<f32>;
@group(${group}) @binding(${startBinding + 2}) var windSamp: sampler;
`
}

/**
 * Shared WGSL sampling function `sampleWindField(posAnchorRel)` returning `vec4f(vx, vy, vz, energy)`
 * in m/s (with smooth edge fade back to the base SF bay wind outside the 80 m x 32 m x 80 m volume).
 */
export const WIND_SAMPLE_WGSL = /* wgsl */ `
fn windBaseFallback(posRelGrid: vec3f, t: f32) -> vec4f {
  let dir = windU.baseWind.xy;
  let spd = windU.baseWind.z;
  let gust = windU.baseWind.w;
  // posRelGrid + phase(gridOrigin) is exact world-wrapped position mod 2048, invariant across 2.5 m grid snaps & consumer anchors.
  let wp = posRelGrid.xz + windU.phaseBurst.xz;
  let wave = sin(dot(wp, dir) * 0.015339808 - t * 1.65) * 0.5 + 0.5;
  let crossW = cos(dot(wp, vec2f(-dir.y, dir.x)) * 0.024543693 + t * 1.15) * 0.25;
  let s = spd * (0.72 + 0.56 * wave * (0.5 + 0.5 * gust));
  return vec4f(dir.x * s - dir.y * crossW * spd, 0.0, dir.y * s + dir.x * crossW * spd, wave * gust);
}

// Samples the 32x16x32 camera-centered 3D wind & shockwave volume at anchor-relative position \`posAnchor\`.
// Blends seamlessly into the analytic SF bay breeze near the outer 12% margin of the volume.
fn sampleWindField(posAnchor: vec3f) -> vec4f {
  let posRelGrid = posAnchor - windU.originAnchor.xyz;
  if (windU.originAnchor.w < 0.5) {
    return windBaseFallback(posRelGrid, windU.invSpanTime.w);
  }
  let uvw = posRelGrid * windU.invSpanTime.xyz;
  let edgeD = min(min(uvw.x, 1.0 - uvw.x), min(min(uvw.y, 1.0 - uvw.y), min(uvw.z, 1.0 - uvw.z)));
  if (edgeD <= 0.0) {
    return windBaseFallback(posRelGrid, windU.invSpanTime.w);
  }
  let w = textureSampleLevel(windTex3d, windSamp, clamp(uvw, vec3f(0.015), vec3f(0.985)), 0.0);
  if (edgeD >= 0.12) {
    return w;
  }
  let base = windBaseFallback(posRelGrid, windU.invSpanTime.w);
  return mix(base, w, smoothstep(0.0, 0.12, edgeD));
}

// Samples the 3D wind field given a position relative to a custom origin offset \`consumerToWindOrigin = windGridOrigin - consumerAnchor\`.
fn sampleWindFieldAt(posConsumerRel: vec3f, consumerToWindOrigin: vec3f) -> vec4f {
  let posRelGrid = posConsumerRel - consumerToWindOrigin;
  if (windU.originAnchor.w < 0.5) {
    return windBaseFallback(posRelGrid, windU.invSpanTime.w);
  }
  let uvw = posRelGrid * windU.invSpanTime.xyz;
  let edgeD = min(min(uvw.x, 1.0 - uvw.x), min(min(uvw.y, 1.0 - uvw.y), min(uvw.z, 1.0 - uvw.z)));
  if (edgeD <= 0.0) {
    return windBaseFallback(posRelGrid, windU.invSpanTime.w);
  }
  let w = textureSampleLevel(windTex3d, windSamp, clamp(uvw, vec3f(0.015), vec3f(0.985)), 0.0);
  if (edgeD >= 0.12) {
    return w;
  }
  let base = windBaseFallback(posRelGrid, windU.invSpanTime.w);
  return mix(base, w, smoothstep(0.0, 0.12, edgeD));
}
`

/**
 * Shared WGSL foliage sway & dappled cluster helper used by Pass 1 (`march-trace.ts`) and Pass 2 (`march-shade.ts`).
 *
 * Packs a foliage hit's sway metadata cleanly into `vis1.z` (`metaValue`, 23 exact integer bits in f32,
 * zero NaN/Inf risk, unused for opaque `LEAVES` `stuff == 13u`):
 *   - bits 0..6   (7b):  octahedral cluster normal X (`0..126`)
 *   - bits 7..13  (7b):  octahedral cluster normal Z (`0..126`)
 *   - bits 14..17 (4b):  signed sway velocity X quantized to `[-7..+7]` (for TAA motion compensation)
 *   - bits 18..21 (4b):  signed sway velocity Z quantized to `[-7..+7]`
 *   - bit  22     (1b):  valid foliage warp flag (`1` when ray-warped)
 */
export const FOLIAGE_META_PACK_WGSL = /* wgsl */ `
fn foliageOctEncode(n: vec3f) -> u32 {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = select(vec2f(0.0), n.xz / l1, l1 > 1e-6);
  if (n.y < 0.0) {
    let sx = select(-1.0, 1.0, p.x >= 0.0);
    let sz = select(-1.0, 1.0, p.y >= 0.0);
    p = vec2f((1.0 - abs(p.y)) * sx, (1.0 - abs(p.x)) * sz);
  }
  let qx = u32(clamp(round((p.x * 0.5 + 0.5) * 126.0), 0.0, 126.0));
  let qz = u32(clamp(round((p.y * 0.5 + 0.5) * 126.0), 0.0, 126.0));
  return (qx & 127u) | ((qz & 127u) << 7u);
}

fn foliageOctDecode(bits: u32) -> vec3f {
  let px = (f32(bits & 127u) / 126.0) * 2.0 - 1.0;
  let pz = (f32((bits >> 7u) & 127u) / 126.0) * 2.0 - 1.0;
  var nx = px;
  var ny = 1.0 - abs(px) - abs(pz);
  var nz = pz;
  if (ny < 0.0) {
    let sx = select(-1.0, 1.0, nx >= 0.0);
    let sz = select(-1.0, 1.0, nz >= 0.0);
    let ox = (1.0 - abs(nz)) * sx;
    let oz = (1.0 - abs(nx)) * sz;
    nx = ox;
    nz = oz;
  }
  return normalize(vec3f(nx, ny, nz));
}

fn isFoliageMeta(packed: u32, metaValue: f32) -> bool {
  // Opaque LEAVES (stuff == 13, no pane bit 24, no wall bit 29) with bit 22 set in exact integer metaValue.
  return (packed & 0x2100000fu) == 13u && metaValue >= 4194304.0;
}

fn packFoliageMeta(clusterN: vec3f, swayDeltaXZ: vec2f) -> f32 {
  let oct = foliageOctEncode(clusterN);
  // Quantize per-frame sway delta in cells ([-0.35, +0.35] cells/frame) into signed 4-bit (-7..+7, biased +7).
  let vx = u32(clamp(round(swayDeltaXZ.x * 20.0) + 7.0, 0.0, 14.0));
  let vz = u32(clamp(round(swayDeltaXZ.y * 20.0) + 7.0, 0.0, 14.0));
  return f32(oct | (vx << 14u) | (vz << 18u) | (1u << 22u));
}

fn unpackFoliageNormal(metaValue: f32) -> vec3f {
  return foliageOctDecode(u32(metaValue) & 0x3fffu);
}

fn unpackFoliageDeltaXZ(metaValue: f32) -> vec2f {
  let bits = u32(metaValue);
  let vx = (f32((bits >> 14u) & 15u) - 7.0) * 0.05;
  let vz = (f32((bits >> 18u) & 15u) - 7.0) * 0.05;
  return vec2f(vx, vz);
}
`

/**
 * Pure CPU mirror of `evalFoliageDisplacement` (used by unit/GPU parity tests to assert
 * bounded displacement inside foliage bricks across extreme wind and blast states).
 */
export function boundFoliageDisplacement(
  windVx: number,
  windVy: number,
  windVz: number,
  gustEnergy: number,
  heightAboveTrunkFactor: number,
  flutterX: number,
  flutterY: number,
  flutterZ: number,
): [number, number, number] {
  const h = Math.max(0, Math.min(1, heightAboveTrunkFactor))
  const flex = h * h * (0.35 + 0.65 * h)
  // Smooth algebraic saturation x / (1 + |x|/lim) guarantees strictly bounded displacement even under extreme blasts.
  const softClamp = (x: number, lim: number) => x / (1 + Math.abs(x) / lim)
  const rawX = (windVx * 0.068 + flutterX * (0.14 + 0.16 * gustEnergy)) * flex
  const rawY = (windVy * 0.032 + flutterY * (0.06 + 0.06 * gustEnergy)) * flex
  const rawZ = (windVz * 0.068 + flutterZ * (0.14 + 0.16 * gustEnergy)) * flex
  const dx = softClamp(rawX, FOLIAGE_WARP_MAX_XZ)
  const dy = softClamp(rawY, FOLIAGE_WARP_MAX_Y)
  const dz = softClamp(rawZ, FOLIAGE_WARP_MAX_XZ)
  return [
    Number.isFinite(dx) ? dx : 0,
    Number.isFinite(dy) ? dy : 0,
    Number.isFinite(dz) ? dz : 0,
  ]
}

/**
 * Compute shader WGSL (`cs_wind_update`, `@workgroup_size(4, 4, 4)`) updating the 32x16x32 `rgba16float`
 * camera-centered 3D wind & shockwave velocity volume from SF bay gusts, fast-moving vehicles, and blasts.
 */
export const WIND_FIELD_COMPUTE_WGSL = /* wgsl */ `
struct WindVehicle {
  // xyz: vehicle center relative to wind grid origin (cells), w: speed (m/s)
  posSpeed: vec4f,
  // xyz: unit forward velocity direction, w: wake radius (cells)
  dirRadius: vec4f,
}

struct WindShock {
  // xyz: blast center relative to wind grid origin (cells), w: current front radius (cells)
  posRadius: vec4f,
  // x: peak velocity (m/s), y: ring width (cells), z: maxRadius (cells), w: active (0..1 decay)
  params: vec4f,
}

struct WindUpdateU {
  // xyz: grid origin wrapped phase mod 2048 (cells), w: time (s)
  phaseTime: vec4f,
  // xyz: cell delta shift from previous frame (curGridCell - prevGridCell), w: dt (s)
  shiftDt: vec4f,
  // xy: base SF bay wind unit dir XZ, z: base wind speed (m/s), w: gust amplitude (0..2)
  baseWind: vec4f,
  // x: vehicleCount, y: shockCount, z: resetHistory (0 or 1), w: groundRelGridY (cells above grid origin)
  counts: vec4f,
  // x: weatherRain (0..1), y: weatherStorm (0..1), z: relaxRate (1/s), w: maxSpeed (m/s)
  tuning: vec4f,
  // xyz: cellSize (25, 20, 25), w: pad
  cellSize: vec4f,
  vehicles: array<WindVehicle, ${MAX_WIND_VEHICLES}>,
  shocks: array<WindShock, ${MAX_WIND_SHOCKWAVES}>,
}

@group(0) @binding(0) var<uniform> wu: WindUpdateU;
@group(0) @binding(1) var prevWindTex: texture_3d<f32>;
@group(0) @binding(2) var currWindOut: texture_storage_3d<rgba16float, write>;

const DIM = vec3i(${WIND_GRID_X}, ${WIND_GRID_Y}, ${WIND_GRID_Z});

fn wHash3(p: vec3f) -> f32 {
  let q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  let d = dot(q, q.yxz + vec3f(33.33));
  return fract((q.x + q.y) * d);
}

fn wNoise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let n000 = wHash3(i);
  let n100 = wHash3(i + vec3f(1.0, 0.0, 0.0));
  let n010 = wHash3(i + vec3f(0.0, 1.0, 0.0));
  let n110 = wHash3(i + vec3f(1.0, 1.0, 0.0));
  let n001 = wHash3(i + vec3f(0.0, 0.0, 1.0));
  let n101 = wHash3(i + vec3f(1.0, 0.0, 1.0));
  let n011 = wHash3(i + vec3f(0.0, 1.0, 1.0));
  let n111 = wHash3(i + vec3f(1.0, 1.0, 1.0));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

@compute @workgroup_size(4, 4, 4)
fn cs_wind_update(@builtin(global_invocation_id) gid: vec3u) {
  let id = vec3i(gid);
  if (any(id >= DIM)) { return; }

  let posLocal = (vec3f(id) + vec3f(0.5)) * wu.cellSize.xyz;
  let worldWrapped = posLocal + wu.phaseTime.xyz;
  let t = wu.phaseTime.w;
  let dt = clamp(wu.shiftDt.w, 0.0, 0.1);
  let dir = wu.baseWind.xy;
  let perp = vec2f(-dir.y, dir.x);
  let baseSpd = wu.baseWind.z;
  let gustAmp = wu.baseWind.w;

  // 1. Global SF Bay wind + rolling coastal gust fronts + vertical boundary-layer shear.
  //    Stronger aloft in tree canopies & overhead wires, calmer near street pavement.
  let hAboveGnd = max(posLocal.y - wu.counts.w, 0.0);
  let shear = mix(0.68, 1.24, smoothstep(0.0, 140.0, hAboveGnd));

  // Base frequency 1/256 gives exact integer lattice periods (8, 16, 12) across the 2048-cell wrap boundary (zero pop).
  let advPos = worldWrapped * 0.00390625 - vec3f(dir.x, 0.0, dir.y) * (t * 0.58);
  let n0 = wNoise3(advPos);
  let n1 = wNoise3(advPos * 2.0 + vec3f(11.3, 4.7, 19.1) - vec3f(dir.x, 0.0, dir.y) * (t * 0.92));
  let n2 = wNoise3(advPos * 1.5 + vec3f(27.1, 13.4, 5.9) + vec3f(0.0, t * 0.35, 0.0));

  let gustWave = smoothstep(0.28, 0.88, n0 * 0.65 + n1 * 0.35);
  let speedNow = baseSpd * shear * (0.62 + 0.76 * gustWave * (0.55 + 0.55 * gustAmp));
  let crossEddy = (n1 - 0.5) * baseSpd * (0.36 + 0.34 * gustAmp) * shear;
  let vertEddy = (n2 - 0.5) * baseSpd * (0.16 + 0.18 * gustAmp);

  var targetVel = vec3f(
    dir.x * speedNow + perp.x * crossEddy,
    vertEddy,
    dir.y * speedNow + perp.y * crossEddy,
  );
  var targetEnergy = clamp(gustWave * (0.45 + 0.75 * gustAmp) * shear, 0.0, 2.0);

  // 2. Fast-moving vehicle slipstream wakes (bow push + trailing downwash + lateral vortex outwash).
  let vCount = min(u32(wu.counts.x), ${MAX_WIND_VEHICLES}u);
  for (var i = 0u; i < vCount; i++) {
    let v = wu.vehicles[i];
    let vSpd = v.posSpeed.w;
    if (vSpd < 1.5) { continue; }
    let rel = posLocal - v.posSpeed.xyz;
    let fwd = v.dirRadius.xyz;
    let rad = max(v.dirRadius.w, 18.0);
    let along = dot(rel, fwd);
    // Wake stretches from 1.2 * rad ahead of nose to 4.5 * rad behind tail.
    if (along > rad * 1.2 || along < -rad * 4.5) { continue; }
    let latVec = rel - fwd * along;
    let latDist = length(latVec);
    let wakeR = rad * (1.0 + max(-along, 0.0) * 0.012);
    if (latDist >= wakeR) { continue; }

    let rNorm = latDist / wakeR;
    let radialW = (1.0 - rNorm * rNorm);
    let radialFalloff = radialW * radialW;
    let speedFactor = clamp((vSpd - 1.5) / 28.0, 0.0, 1.5);
    let latDir = select(vec3f(0.0, 1.0, 0.0), latVec / latDist, latDist > 0.5);

    if (along >= 0.0) {
      // Bow displacement ahead of fast vehicle pushes air outward & slightly forward.
      let bowW = (1.0 - along / (rad * 1.2)) * radialFalloff * speedFactor;
      targetVel += (latDir * 0.85 + fwd * 0.55) * (bowW * vSpd * 0.65);
      targetEnergy += bowW * 1.1;
    } else {
      // Trailing slipstream pulls air behind the car, expands laterally, and creates overhead downwash sag.
      let tailT = clamp(-along / (rad * 4.5), 0.0, 1.0);
      let tailW = (1.0 - tailT) * (1.0 - tailT * 0.5) * radialFalloff * speedFactor;
      let swirl = sin(tailT * 9.42 + rNorm * 3.14) * 0.25;
      // Overhead wires & canopies above the car feel downward draft sag; ground grass feels outward blast.
      let downwash = select(0.22, -0.42, rel.y > 6.0);
      targetVel += (fwd * 0.92 + latDir * (0.58 + swirl) + vec3f(0.0, downwash, 0.0)) * (tailW * vSpd * 0.85);
      targetEnergy += tailW * 1.65;
    }
  }

  // 3. Expanding explosion & combat shockwave pressure shells.
  let sCount = min(u32(wu.counts.y), ${MAX_WIND_SHOCKWAVES}u);
  var shockImpulse = vec3f(0.0);
  var shockEnergy = 0.0;
  for (var i = 0u; i < sCount; i++) {
    let s = wu.shocks[i];
    let sWeight = s.params.w;
    if (sWeight <= 0.001) { continue; }
    let rel = posLocal - s.posRadius.xyz;
    let d = length(rel);
    let maxR = max(s.params.z, 20.0);
    if (d > maxR * 1.25) { continue; }
    let frontR = s.posRadius.w;
    let ringW = max(s.params.y, 16.0);
    let distToFront = (d - frontR) / ringW;
    let shell = exp(-distToFront * distToFront);
    // Slight negative overpressure suction tail immediately behind the front for realistic whip-back.
    // Never use pow(neg, 2.0) in WGSL (undefined/NaN on negative base); square explicitly instead.
    let backArg = (d - (frontR - ringW * 1.35)) / (ringW * 1.2);
    let behind = exp(-(backArg * backArg)) * 0.22;
    let radialDir = select(vec3f(0.0, 1.0, 0.0), rel / d, d > 0.5);
    let distAtten = clamp(1.0 - d / (maxR * 1.25), 0.0, 1.0);
    let wave = (shell - behind) * sWeight * distAtten;
    shockImpulse += (radialDir + vec3f(0.0, 0.24 * shell, 0.0)) * (wave * s.params.x);
    shockEnergy += shell * sWeight * distAtten * 2.5;
  }

  // 4. Temporal reprojection & exponential smoothing across camera cell shifts.
  var outVal = vec4f(targetVel + shockImpulse, targetEnergy + shockEnergy);
  if (wu.counts.z < 0.5 && dt > 0.0001) {
    let prevId = id + vec3i(round(wu.shiftDt.xyz));
    if (all(prevId >= vec3i(0)) && all(prevId < DIM)) {
      let prev = textureLoad(prevWindTex, prevId, 0);
      // Fast exponential relaxation toward base+slipstream target, immediate injection of shock fronts.
      let alpha = 1.0 - exp(-dt * max(wu.tuning.z, 2.0));
      let smoothedVel = mix(prev.rgb, targetVel, alpha) + shockImpulse * clamp(dt * 12.0, 0.25, 1.0);
      let smoothedE = max(mix(prev.a, targetEnergy, alpha), shockEnergy);
      outVal = vec4f(smoothedVel, smoothedE);
    }
  }

  // Hard physical finite clamp: guarantees zero NaN/Inf/blow-up for every downstream consumer.
  let maxSpd = max(wu.tuning.w, 5.0);
  let spdSq = dot(outVal.rgb, outVal.rgb);
  if (!(spdSq >= 0.0 && spdSq < 1e12)) {
    outVal = vec4f(0.0);
  } else if (spdSq > maxSpd * maxSpd) {
    outVal = vec4f(outVal.rgb * (maxSpd * inverseSqrt(spdSq)), outVal.a);
  }
  outVal.a = clamp(select(0.0, outVal.a, outVal.a >= 0.0 && outVal.a < 1e6), 0.0, 4.0);

  textureStore(currWindOut, id, outVal);
}
`
