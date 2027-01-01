// Vehicle-agnostic sculpted-car lighting optics, live illuminated displays & weather response WGSL hooks (#2163, #2185).
// Wave 3.1:
//   1. Layered headlight/DRL/amber-diode & ruby light-guide/moulded/reverse taillight optics with
//      depth-parallax reflector cores (`lampReturn`), view-angle Fresnel halos, asymmetric per-side
//      `lampDamage` attenuation + deterministic electrical flicker (`[headL, headR, tailL, tailR]`),
//      and exposure-calibrated day vs rainy-night HDR soft-shoulder emission.
//   2. Generic `modelParams`-driven cabin digital cluster display (anti-aliased 7-segment speed readout
//      with soft OLED halo), live P/R/N/D gear indicator highlight, illuminated gauge needles, and warm
//      night switch/dial backlighting driven by `bulbs.x` and `litNightWeight()`.
//   3. Weather & rain surface coupling: velocity-aligned slipstream raindrop streaks (constant-rate
//      hash-periodic drift so speed changes never slide or reverse droplets), fixed-center dual-scale
//      beading micro-normals with smooth `fw` AA fade (strictly disabled on interior cabin surfaces),
//      and physically-based wet clearcoat darkening & roughness sharpening (`vehiclePbrWeatherSurface`).
// All hooks execute in uniform control flow (safe for `fwidth`/`dpdx`/`textureSample`), use single exits
// for predictable WebKit Metal AGX compile times, and contain zero vehicle-specific constants.

/** Frozen physical, AA, damage & HDR tuning constants pinned 1:1 against `VEHICLE_PBR_LIGHTS_WGSL`. */
export const VEHICLE_PBR_LIGHTS_SPEC = Object.freeze({
  // Per-side lamp damage curve & centerline transition
  sideBlendHalfFineCells: 2.0,
  lampDamageKillAt: 0.85,
  lampFlickerStart: 0.28,
  lampFlickerFull: 0.45,
  lampFlickerDepth: 0.85,
  // Day/night HDR exposure calibration & luminance soft-shoulder ceilings
  lampDayCeiling: 4.2,
  lampNightCeiling: 11.5,
  lampNightRainCeilingBoost: 0.15,
  // Emergency strobe pulse shaping & HDR ceiling (roles 13u red / 14u blue)
  strobeOffCut: 0.12,
  strobeOnCut: 0.22,
  strobeDayDrive: 1.45,
  strobeNightDrive: 2.15,
  strobeCeilScale: 0.85,
  cabinSwitchDayScale: 0.78,
  cabinSwitchNightScale: 1.42,
  cabinSwitchDayCeiling: 1.55,
  cabinSwitchNightCeiling: 2.30,
  cabinDisplayDayCeiling: 2.20,
  cabinDisplayNightCeiling: 2.60,
  // Raindrop beading, constant-rate hash-periodic streaks & wet clearcoat bounds
  rainStreakDriftRate: 2.0,
  rainStreakPeriodCells: 64.0,
  rainStreakWrapSec: 32.0,
  rainCoarseAaStartFw: 0.22,
  rainCoarseAaEndFw: 0.48,
  rainFineAaStartFw: 0.08,
  rainFineAaEndFw: 0.24,
  rainStreakAaStartFw: 0.14,
  rainStreakAaEndFw: 0.42,
  rainMaxSlope: 0.65,
  wetMinRoughness: 0.045,
  wetMinAlbedoScale: 0.58,
})

export const VEHICLE_PBR_LIGHTS_WGSL = /* wgsl */ `
// Branchless bit-packed 7-segment digit mask (avoids dynamically-indexed local var arrays on Metal).
fn sculptedDigitBits(val: u32) -> u32 {
  let w0 = 63u | (6u << 7u) | (91u << 14u) | (79u << 21u);
  let w1 = 102u | (109u << 7u) | (125u << 14u) | (7u << 21u);
  let w2 = 127u | (111u << 7u);
  let word = select(select(w2, w1, val < 8u), w0, val < 4u);
  return (word >> ((val & 3u) * 7u)) & 127u;
}

// Generic 7-segment numeric readout in display-local millimetres, scaled to manifest display height.
// Returns (coreMask, haloMask) for crisp AA digits with soft automotive OLED phosphor scatter.
fn sculptedSevenSegField(xy: vec2f, value: u32, centerY: f32, halfHeight: f32, footprint: f32) -> vec2f {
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
  let a = max(0.16, min(2.2, max(footprint, 0.0) * scale * 0.5));
  let hmask = select(select(8u, 1u, y > 0.0), 64u, abs(y) < 7.4);
  let vmask = select(select(16u, 4u, x > 0.0), select(32u, 2u, x > 0.0), y > 0.0);
  let dh = length(vec2f(max(abs(x) - hw + 0.68, 0.0), min(abs(y), abs(abs(y) - 14.8))));
  let dv = length(vec2f(abs(x) - hw, max(abs(abs(y) - 7.4) - 6.33, 0.0)));
  let d = min(select(99.0, dh, (bits & hmask) != 0u), select(99.0, dv, (bits & vmask) != 0u));
  let core = 1.0 - smoothstep(r - a, r + a, d);
  let halo = exp(-max(d - r, 0.0) * 0.42) * (1.0 - smoothstep(r, r + 5.2, d)) * (1.0 - core * 0.65);
  return vec2f(core, halo);
}

// Backward-compatible scalar 7-segment mask helper.
fn sculptedSevenSeg(xy: vec2f, value: u32, centerY: f32, halfHeight: f32, footprint: f32) -> f32 {
  return sculptedSevenSegField(xy, value, centerY, halfHeight, footprint).x;
}

// Hue-preserving luminance HDR soft-shoulder so lamps & displays keep chromaticity in daylight
// while blooming cleanly into HDR at night without unbounded clipping.
fn vehiclePbrLampHdrShoulder(col: vec3f, ceiling: f32) -> vec3f {
  var outCol = max(col, vec3f(0.0));
  let peak = max(outCol.r, max(outCol.g, outCol.b));
  let safeCeil = max(ceiling, 0.1);
  let knee = safeCeil * 0.55;
  if (peak > knee) {
    let excess = peak - knee;
    let span = max(safeCeil - knee, 0.05);
    let compressed = knee + (excess * span) / (excess + span);
    outCol *= compressed / peak;
  }
  return outCol;
}

// Monotone per-side lamp damage attenuation with deterministic partial-damage electrical flicker.
// dmg == 0 => 1.0 intact; dmg in (0.28, 0.85) => attenuated + unstable dip; dmg >= 0.85 => 0.0 killed.
fn vehiclePbrLampHealth(dmgRaw: f32, seed: f32) -> f32 {
  let dmg = clamp(dmgRaw, 0.0, 1.0);
  var health = 1.0 - smoothstep(0.0, 0.85, dmg);
  let flickerBand = smoothstep(0.28, 0.45, dmg);
  if (flickerBand > 0.001 && health > 0.0001) {
    let tStep = floor(max(g.time, 0.0) * 14.0);
    let h = finishHash(vec2f(tStep + seed * 17.3, seed * 7.1 + 3.1));
    let dip = smoothstep(0.18, 0.55, h.x);
    health *= mix(1.0, 0.20 + 0.80 * dip, flickerBand * 0.85);
  }
  return clamp(health, 0.0, 1.0);
}

// Environmental exposure calibration: keeps daylight lamps rich and non-clipping while lifting
// rainy-night output cleanly above the bloom threshold despite lower night exposure.
fn vehiclePbrLampEnvGain(exposure: f32, nightW: f32, rain: f32) -> f32 {
  let expSafe = max(exposure, 0.12);
  let expComp = clamp(0.85 / expSafe, 0.58, 1.85);
  let nightRainBoost = 1.0 + nightW * (0.48 + 0.24 * clamp(rain, 0.0, 1.0));
  return mix(0.76, expComp * nightRainBoost, 0.35 + 0.65 * nightW);
}

// Velocity-aligned slipstream raindrop streak normal slope in panel space.
// Uses constant lattice scale and constant hash-periodic drift (2.0 cells/s over 64-cell period / 32 s)
// so changing vehicle speed smoothly modulates streak stretch & opacity with zero sliding, reversal,
// or wrap pops. driftSign = +1 flows backward across paint panels; -1 flows upward on steep windscreens.
fn vehiclePbrRainStreakSlope(
  panel: vec2f,
  fw: f32,
  speed: f32,
  rain: f32,
  tWrap: f32,
  driftSign: f32,
) -> vec2f {
  let fSafe = max(fw, 0.0);
  let streakW = smoothstep(0.12, 0.72, speed) * rain * (1.0 - smoothstep(0.14, 0.42, fSafe));
  var outSlope = vec2f(0.0);
  if (streakW > 0.001) {
    let laneY = panel.y * 2.25;
    let laneId = floor(laneY);
    let laneHash = finishHash(vec2f(laneId, 4.13));
    let driftX = driftSign * tWrap * 2.0;
    let qx = panel.x * 0.26 + laneHash.x * 5.7 + driftX;
    let rawCellX = floor(qx);
    let cellX = rawCellX - floor(rawCellX / 64.0) * 64.0;
    let seed = finishHash(vec2f(cellX, laneId) + vec2f(11.3, 29.7));
    let dropLive = smoothstep(1.0 - rain * 0.92, 1.12 - rain * 0.92, seed.z);
    if (dropLive > 0.001) {
      let fx = fract(qx) - 0.5;
      let fy = fract(laneY) - 0.5 - (seed.y - 0.5) * 0.34;
      // Tapered wind-driven rivulet: speed stretches length & opacity around a fixed cell center.
      let halfLen = 0.22 + 0.20 * speed;
      let along = clamp(1.0 - abs(fx) / max(halfLen, 0.05), 0.0, 1.0);
      let headWeight = smoothstep(-halfLen, halfLen * 0.75, fx * driftSign);
      let halfW = (0.085 + 0.055 * seed.x) * (0.45 + 0.55 * headWeight);
      let uCross = fy / max(halfW, 0.02);
      let crossEnv = max(1.0 - uCross * uCross, 0.0);
      let profile = along * crossEnv * dropLive * streakW;
      let sy = clamp(uCross, -1.0, 1.0) * profile * 0.34;
      let sx = (fx / max(halfLen, 0.05)) * profile * 0.09;
      outSlope = vec2f(sx, sy);
    }
  }
  return outSlope;
}

// Weather micro-detail normal slope in panel space (fixed-center dual-scale raindrop beading &
// velocity-aligned slipstream streaks, fading cleanly with fw AA and disabled on interior cabin).
// Called in uniform control flow; gates output internally on exterior paint/glass flags.
fn vehiclePbrWeatherNormalSlope(
  panel: vec2f,
  fw: f32,
  m: SculptedMaterial,
  motion: vec4f,
  nv: f32,
) -> vec2f {
  var slope = vec2f(0.0);
  let fSafe = max(fw, 0.0);
  let isExterior = (m.flags.x > 0.0 || m.optics.y > 0.0) && m.flags.y < 0.5;
  let rain = clamp(motion.w, 0.0, 1.0);
  if (isExterior && fSafe < 0.5 && rain > 0.001) {
    let speed = clamp(motion.y, 0.0, 1.0);
    let tWrap = fract(max(g.time, 0.0) / 32.0) * 32.0;
    let coarseAA = 1.0 - smoothstep(0.22, 0.48, fSafe);
    let fineAA = 1.0 - smoothstep(0.08, 0.24, fSafe);
    // Keep bead centers fixed in panel space as speed changes (rainSlope stretches via fn_bead_aspect).
    let primary = rainSlope(panel, fSafe, speed, rain);
    // Secondary fine micro-droplets between large beads (fades out earlier to stay TAA-quiet).
    var fineDrop = vec2f(0.0);
    if (fineAA > 0.001) {
      let finePanel = panel * 1.85 + vec2f(13.7, 7.3);
      fineDrop = rainSlope(finePanel, fSafe * 1.85, speed * 0.65, rain * 0.85) * (0.38 * fineAA);
    }
    // Flip streak drift sign on glass so wind pushes streaks upward on steep windscreens.
    let driftSign = select(1.0, -1.0, m.optics.y > 0.0);
    let streak = vehiclePbrRainStreakSlope(panel, fSafe, speed, rain, tWrap, driftSign);
    let combined = (primary + fineDrop + streak) * coarseAA;
    let mag = length(combined);
    let clamped = select(combined, combined * (0.65 / max(mag, 1e-5)), mag > 0.65);
    slope = select(clamped, wetPaneSlope(clamped, clamp(nv, 0.0, 1.0)), m.optics.y > 0.0);
  }
  return slope;
}

// Smooth 3D body-space value noise for lower-sill / behind-wheel road grime layering (distance-AA faded).
fn vehiclePbrGrimeNoise(p: vec3f) -> f32 {
  let c = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let n00 = finishHash(c.xy + vec2f(c.z * 17.3, c.z * 31.7)).x;
  let n10 = finishHash(c.xy + vec2f(1.0 + c.z * 17.3, c.z * 31.7)).x;
  let n01 = finishHash(c.xy + vec2f(c.z * 17.3, 1.0 + c.z * 31.7)).x;
  let n11 = finishHash(c.xy + vec2f(1.0 + c.z * 17.3, 1.0 + c.z * 31.7)).x;
  let z1 = c.z + 1.0;
  let m00 = finishHash(c.xy + vec2f(z1 * 17.3, z1 * 31.7)).x;
  let m10 = finishHash(c.xy + vec2f(1.0 + z1 * 17.3, z1 * 31.7)).x;
  let m01 = finishHash(c.xy + vec2f(z1 * 17.3, 1.0 + z1 * 31.7)).x;
  let m11 = finishHash(c.xy + vec2f(1.0 + z1 * 17.3, 1.0 + z1 * 31.7)).x;
  let lo = mix(mix(n00, n10, w.x), mix(n01, n11, w.x), w.y);
  let hi = mix(mix(m00, m10, w.x), mix(m01, m11, w.x), w.y);
  return mix(lo, hi, w.z);
}

// Physically-based body-locked road grime & wet clearcoat darkening/roughness sharpening in rain.
// Called in uniform control flow inside sculptedLit; strictly disabled on interior cabin surfaces,
// wheels (owned by vehicle-pbr-wheels.ts), glass, lamps, mirrors & plates, and strict no-op when dry & clean.
fn vehiclePbrWeatherSurface(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  fw: f32,
  motion: vec4f,
) -> SculptedSurface {
  var outSurf = surf;
  let grime = clamp(motion.z, 0.0, 1.0);
  let rain = clamp(motion.w, 0.0, 1.0);
  let cabin = m.flags.y > 0.5;
  let isWheel = (in.ids.x >= 3u && in.ids.x < 11u) || (in.ids.x >= 16u && in.ids.x < 20u);
  let isGlass = m.optics.y > 0.001;
  let isLamp = (in.ids.z >= 1u && in.ids.z <= 3u) || in.ids.z == 13u || in.ids.z == 14u || (m.flags.w >= 2.0 && m.flags.w <= 5.0);
  let isMirror = m.flags.w == 6.0;
  let isPlate = (in.ids.z == 12u) || (m.flags.w == 8.0);
  if (!cabin && !isWheel && !isGlass && !isLamp && !isMirror && !isPlate && grime > 0.001) {
    // Body-locked coordinates in authored meters (y = 0 at tire contact, +x forward, +/-z flanks).
    let carP = in.rest * modelParams.scale.y;
    let wheelR = select(0.35, modelParams.scale.w, modelParams.scale.w > 0.05);
    let pose = sculptedPose[in.car].bone[in.ids.x];
    let localNRaw = (vec4f(outSurf.n, 0.0) * pose).xyz;
    let localNLen2 = dot(localNRaw, localNRaw);
    let localN = select(vec3f(0.0, 1.0, 0.0), localNRaw * inverseSqrt(localNLen2), localNLen2 > 1e-8);
    let lowBand = 1.0 - smoothstep(wheelR * 0.45, wheelR * 2.25, carP.y);
    let upReject = 1.0 - smoothstep(0.22, 0.72, localN.y);
    let rearWake = smoothstep(0.25, -1.35, carP.x);
    let frontWake = (1.0 - smoothstep(0.35, 1.15, abs(carP.x - 0.55))) * smoothstep(0.25, 0.70, abs(localN.z));
    let sprayBias = clamp(0.42 + 0.58 * max(rearWake, frontWake), 0.0, 1.0);
    let coarseN = vehiclePbrGrimeNoise(carP * 3.8 + vec3f(3.1, 0.7, 5.4));
    let fineAA = 1.0 - smoothstep(0.18, 0.65, max(fw, 0.0));
    let fineN = mix(0.5, vehiclePbrGrimeNoise(carP * 11.5 + vec3f(11.7, 2.3, 19.1)), fineAA);
    let mottle = clamp(coarseN * 0.68 + fineN * 0.32, 0.0, 1.0);
    let grimeMask = clamp(grime * lowBand * sprayBias * upReject * (0.58 + 0.42 * mottle) * 0.62, 0.0, 0.58);
    if (grimeMask > 0.001) {
      let dustCol = vec3f(0.115, 0.106, 0.095);
      outSurf.base = vec4f(mix(outSurf.base.rgb, dustCol, grimeMask * 0.78), outSurf.base.a);
      outSurf.rough = clamp(mix(outSurf.rough, 0.84, grimeMask * 0.85), 0.045, 1.0);
      outSurf.coat = clamp(outSurf.coat * (1.0 - grimeMask * 0.72), 0.0, 1.0);
      outSurf.coatR = clamp(mix(outSurf.coatR, 0.48, grimeMask * 0.75), 0.045, 1.0);
      outSurf.metal = clamp(outSurf.metal * (1.0 - grimeMask * 0.55), 0.0, 1.0);
      outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);
    }
  }
  if (!cabin && !isWheel && rain > 0.001) {
    // Upward-facing panels (hood, roof, trunk) accumulate a thicker water film than undersides.
    let upWeight = smoothstep(-0.35, 0.55, outSurf.n.y);
    let wetness = rain * mix(0.35, 1.0, upWeight);
    let minCurvRough = clamp(sqrt(sqrt(0.045 * 0.045 * 0.045 * 0.045 + outSurf.variance)), 0.045, 1.0);
    // Monotone roughness sharpening under the liquid water film (respecting curvature AA & 0.045 floor).
    let roughDrop = wetness * (0.18 + 0.42 * smoothstep(0.08, 0.75, outSurf.rough));
    let targetRough = max(minCurvRough, outSurf.rough * (1.0 - roughDrop));
    outSurf.rough = clamp(min(outSurf.rough, targetRough), 0.045, 1.0);
    let coatDrop = wetness * (0.22 + 0.35 * smoothstep(0.05, 0.45, outSurf.coatR));
    let targetCoatR = max(minCurvRough, outSurf.coatR * (1.0 - coatDrop));
    outSurf.coatR = clamp(min(outSurf.coatR, targetCoatR), 0.045, 1.0);
    if (!isGlass) {
      // Porosity-aware dielectric diffuse darkening (bare metals resist darkening; matte trim darkens more).
      let dielectric = 1.0 - outSurf.metal * 0.85;
      let porosity = clamp(0.18 + 0.62 * smoothstep(0.14, 0.85, surf.rough) * (1.0 - 0.55 * surf.coat), 0.14, 0.78);
      let albedoScale = clamp(1.0 - wetness * porosity * dielectric * 0.52, 0.58, 1.0);
      outSurf.base = vec4f(max(outSurf.base.rgb, vec3f(0.0)) * albedoScale, outSurf.base.a);
      // Liquid water film adds clearcoat reflection sheen on matte/uncoated exterior surfaces.
      let waterFilmCoat = mix(outSurf.coat, 0.72, wetness * 0.75);
      outSurf.coat = clamp(max(outSurf.coat, waterFilmCoat), 0.0, 1.0);
      outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);
    }
  }
  return outSurf;
}

// Lamp, layered optical housing, backlit cabin switches/gauges & manifest-driven digital cluster emissive.
// Called in uniform control flow (safe for fwidth/textureSample); single exit for Metal AGX compile speed.
fn vehiclePbrLampEmissive(
  in: SculptedV,
  m: SculptedMaterial,
  baseEm: vec3f,
  fw: f32,
  bulbs: vec4f,
  lampDamage: vec4f,
) -> vec3f {
  var em = baseEm;
  let fSafe = max(fw, 0.0);
  let cabin = m.flags.y > 0.5;
  let nightW = litNightWeight();
  let rain = clamp(sculptedPose[in.car].surface.w, 0.0, 1.0);
  let exposure = max(u.ambient.w * knobs.lighting0.x, 0.12);
  let envGain = vehiclePbrLampEnvGain(exposure, nightW, rain);
  let lampGlowGain = max(knobs.lamps0.x, 0.0);
  let drlGain = max(knobs.lamps0.y, 0.0);
  let lensFresnelGain = clamp(knobs.lamps0.z, 0.0, 3.0);
  let headOn = clamp(bulbs.x, 0.0, 1.0);
  let switchDrive = max(headOn * (0.35 + 0.65 * nightW), nightW * 0.72);

  // ── 1. Illuminated Cabin Instruments, Switches & Manifest-Driven Cluster Display ──
  if (cabin) {
    let emPeak = max(baseEm.r, max(baseEm.g, baseEm.b));
    let expCompCabin = clamp(0.85 / exposure, 0.72, 1.55);
    let displayGain = mix(0.95, 0.84 * expCompCabin, nightW);
    let displayCeil = mix(2.20, 2.60, nightW);
    let displayAccent = select(vec3f(0.85, 0.92, 1.0), modelParams.displayColor.rgb, modelParams.displayOrigin.w > 0.5);

    // 1a. Generic UV/bounds-driven digital cluster display (zero hardcoded vehicle coordinates).
    var onDisplayPlane = false;
    if (m.flags.z > 0.5 && modelParams.displayOrigin.w > 0.5) {
      let q = (in.rest * modelParams.scale.y - modelParams.displayOrigin.xyz) * 1000.0;
      let planeDist = abs(dot(modelParams.displayPlane.xyz, q) + modelParams.displayPlane.w);
      if (
        abs(q.z) < modelParams.displayBounds.x &&
        abs(q.y - modelParams.displayBounds.y) < modelParams.displayBounds.z &&
        planeDist < modelParams.displayBounds.w
      ) {
        onDisplayPlane = true;
        // Subtle OLED/VA cluster screen backlight lift; authored cluster graphics stay crisp in daylight.
        let panelLift = displayAccent * (0.02 + 0.045 * switchDrive);
        var segGlow = vec3f(0.0);
        if (bulbs.w > 0.5) {
          let seg = sculptedSevenSegField(
            q.zy,
            u32(bulbs.w),
            modelParams.displayBounds.y,
            modelParams.displayBounds.z,
            fSafe * modelParams.scale.z,
          );
          segGlow = modelParams.displayColor.rgb * (seg.x + seg.y * 0.24) * displayGain;
        }
        em = vehiclePbrLampHdrShoulder(em * mix(0.95, 1.0, switchDrive) + panelLift + segGlow, displayCeil);
      }
    }

    // 1b. Live gear indicator highlight (roles 6..11: zero glyph, selector frame, P/R/N/D glyphs).
    if (!onDisplayPlane && in.ids.z >= 6u && in.ids.z <= 11u) {
      if (in.ids.z == 6u) {
        em = vehiclePbrLampHdrShoulder(max(baseEm, displayAccent * 0.45) * displayGain, displayCeil);
      } else if (in.ids.z == 7u) {
        let frameCol = max(baseEm, displayAccent * 0.32);
        em = vehiclePbrLampHdrShoulder(frameCol * displayGain * (0.95 + 0.40 * switchDrive), displayCeil);
      } else {
        let activeGear = abs(f32(in.ids.z - 8u) - sculptedPose[in.car].dash.x) < 0.5;
        let glyphBase = max(baseEm, displayAccent * select(0.14, 0.55, activeGear));
        let glyphScale = select(0.28 + 0.34 * switchDrive, 1.25 + 0.40 * switchDrive, activeGear);
        em = vehiclePbrLampHdrShoulder(glyphBase * displayGain * glyphScale, displayCeil);
      }
    } else if (!onDisplayPlane) {
      // 1c. Backlit cabin switches, console legends, gauges & analog instrument needles.
      // Preserves legible neutral brightness in daylight while warming & lifting cleanly at night.
      let switchScale = mix(0.78, 1.42 * expCompCabin, switchDrive);
      let warmTint = mix(vec3f(1.0), vec3f(1.08, 0.93, 0.78), 0.34 * nightW * switchDrive);
      let switchCeil = mix(1.55, 2.30, nightW);
      let isNeedle = in.ids.x == 12u || in.ids.x == 13u;
      if (emPeak > 0.002) {
        em = vehiclePbrLampHdrShoulder(baseEm * warmTint * switchScale, switchCeil);
      } else if (isNeedle && switchDrive > 0.05) {
        em = vehiclePbrLampHdrShoulder(vec3f(0.92, 0.24, 0.06) * (0.14 + 0.38 * switchDrive), switchCeil);
      }
    }
  } else if ((in.ids.z >= 1u && in.ids.z <= 3u) || in.ids.z == 13u || in.ids.z == 14u) {
    // ── 2. Exterior Layered Headlight, DRL, Taillight, Side-Marker & Emergency Strobe Optics ──
    let nRaw = in.n;
    let nWorld = nRaw * inverseSqrt(max(dot(nRaw, nRaw), 1e-8));
    let vRaw = u.eye.xyz - in.p;
    let vWorld = vRaw * inverseSqrt(max(dot(vRaw, vRaw), 1e-8));
    let nv = clamp(abs(dot(nWorld, vWorld)), 0.05, 1.0);
    let fresnel = pow(max(1.0 - nv, 0.0), 2.6) * lensFresnelGain;
    let coreFocus = pow(nv, 1.65);

    // Depth-parallax internal reflector & projector pin core in bone-local panel coordinates.
    let pose = sculptedPose[in.car].bone[in.ids.x];
    let localNRaw = (vec4f(nWorld, 0.0) * pose).xyz;
    let localN = localNRaw * inverseSqrt(max(dot(localNRaw, localNRaw), 1e-8));
    let panel = panelUV(in.rest, localN);
    let boneScale = max(length(pose[0].xyz), 1e-5);
    let localV = (vec4f(vWorld, 0.0) * pose).xyz / boneScale;
    let aN = abs(localN);
    let ray2 = select(
      select(localV.xy, localV.xz, aN.y > aN.z),
      localV.yz,
      aN.x > max(aN.y, aN.z),
    );
    let parallax = clamp(ray2 / max(nv, 0.25), vec2f(-0.85), vec2f(0.85));
    let reflector = lampReturn(panel * 0.34, parallax, fSafe * 0.34);

    // Asymmetric per-side lamp damage with constant per-side flicker seeds blended smoothly across Z=0
    // (avoids per-pixel hash jitter across continuous full-width light bars).
    let sideBlend = smoothstep(-2.0, 2.0, in.rest.z);
    let carSeed = f32(in.car) * 3.7;
    let headHealthL = vehiclePbrLampHealth(lampDamage.x, carSeed + 1.3);
    let headHealthR = vehiclePbrLampHealth(lampDamage.y, carSeed + 4.2);
    let tailHealthL = vehiclePbrLampHealth(lampDamage.z, carSeed + 11.7);
    let tailHealthR = vehiclePbrLampHealth(lampDamage.w, carSeed + 15.4);
    let lampCeil = mix(4.2, 11.5, nightW) * (1.0 + 0.15 * rain * nightW);
    let emPeak = max(baseEm.r, max(baseEm.g, baseEm.b));
    let hasEm = smoothstep(0.002, 0.025, emPeak);

    if (in.ids.z == 1u) {
      // Headlights: projector core, arctic-white DRL diffuser, amber diode & view-angle Fresnel halo.
      let headHealth = mix(headHealthL, headHealthR, sideBlend);
      let headPower = clamp(bulbs.x, 0.0, 2.0);
      let isAmber = baseEm.r > baseEm.b * 2.2 && baseEm.g > baseEm.b * 1.3 && emPeak > 0.01;
      var headRad = vec3f(0.0);
      if (isAmber) {
        let amberPower = 0.72 + 0.58 * min(headPower, 1.2);
        let amberCore = baseEm * amberPower * (0.82 + 0.28 * coreFocus + 0.26 * reflector);
        let amberHalo = vec3f(0.48, 0.17, 0.01) * fresnel * (0.28 + 0.36 * min(headPower, 1.0));
        headRad = (amberCore + amberHalo) * envGain * lampGlowGain;
      } else {
        let drlCol = mix(baseEm, vec3f(0.92, 0.965, 1.0) * max(emPeak, 0.0), 0.18);
        let drlBody = drlCol * (0.64 + 0.62 * headPower) * drlGain * (0.86 + 0.28 * coreFocus);
        let projMask = max(hasEm, select(0.0, 1.0, m.flags.w == 2.0));
        let projCore = vec3f(0.92, 0.96, 1.0) * reflector * (0.26 + 1.20 * headPower) * (0.45 + 0.55 * coreFocus) * projMask;
        let drlHalo = mix(drlCol, vec3f(0.84, 0.93, 1.0) * max(emPeak, 0.25), 0.45) * fresnel * (0.20 + 0.44 * headPower) * projMask;
        headRad = (drlBody + projCore + drlHalo) * envGain * lampGlowGain;
      }
      em = vehiclePbrLampHdrShoulder(headRad * headHealth, lampCeil);
    } else if (in.ids.z == 2u) {
      // Taillights: continuous ruby light guide, moulded ruby lens, reverse light pipe & generic fallback.
      let tailHealth = mix(tailHealthL, tailHealthR, sideBlend);
      let running = clamp(bulbs.x, 0.0, 1.0);
      let brake = clamp(bulbs.y, 0.0, 1.5);
      let reverse = clamp(bulbs.z, 0.0, 1.0);
      var tailRad = vec3f(0.0);
      if (m.flags.w == 3.0) {
        // Continuous ruby light guide: smooth internal scatter + intense brake core escalation.
        let guideDrive = 0.58 + 1.38 * running + 5.20 * brake;
        let scatter = 0.86 + 0.24 * coreFocus + 0.22 * reflector + 0.30 * fresnel;
        let brakeCoreTint = vec3f(1.0, 0.14, 0.03) * brake * (0.55 * coreFocus + 0.35 * reflector) * hasEm;
        tailRad = (baseEm * guideDrive * scatter + brakeCoreTint) * envGain * lampGlowGain;
      } else if (m.flags.w == 4.0) {
        // Moulded ruby lens: faceted internal reflector scatter + Fresnel ruby rim wrap.
        let mouldedDrive = 0.68 + 1.05 * running + 2.25 * brake;
        let facetScatter = 0.80 + 0.34 * reflector + 0.36 * fresnel;
        let brakeHalo = vec3f(0.85, 0.05, 0.02) * brake * (0.28 * fresnel + 0.24 * reflector) * hasEm;
        tailRad = (baseEm * mouldedDrive * facetScatter + brakeHalo) * envGain * lampGlowGain;
      } else if (m.flags.w == 5.0) {
        // Light pipe & reverse housing: crisp reverse-white emission + subtle running pipe glow.
        let revEmit = vec3f(1.0, 0.985, 0.94) * reverse * (3.6 + 1.15 * reflector + 0.45 * coreFocus + 0.30 * fresnel);
        let pipeRunning = baseEm * (0.45 + 0.85 * running) * (0.88 + 0.22 * reflector);
        tailRad = (pipeRunning + revEmit) * envGain * lampGlowGain;
      } else {
        // Generic taillight fallback for future sculpted vehicles without custom opticalRoles.
        let genDrive = 0.58 + 1.10 * running + 3.40 * brake;
        let genScatter = 0.85 + 0.25 * reflector + 0.28 * fresnel;
        tailRad = baseEm * genDrive * genScatter * envGain * lampGlowGain;
      }
      em = vehiclePbrLampHdrShoulder(tailRad * tailHealth, lampCeil);
    } else if (in.ids.z == 3u) {
      // Side markers (role == 3u): front/rear corner damage aware with smooth blend across centerlines.
      let frontBlend = smoothstep(-2.0, 2.0, in.rest.x);
      let markerHealth = mix(mix(tailHealthL, tailHealthR, sideBlend), mix(headHealthL, headHealthR, sideBlend), frontBlend);
      let markerDrive = 0.30 + 0.58 * headOn + 0.22 * nightW;
      let markerRad = baseEm * markerDrive * (0.86 + 0.32 * fresnel + 0.18 * reflector) * envGain * lampGlowGain;
      em = vehiclePbrLampHdrShoulder(markerRad * markerHealth, lampCeil * 0.55);
    } else {
      // Emergency strobes (role == 13u red, 14u blue): live alternating pulse synchronized with
      // vehicle flashers; off-half residual (<= 0.12), strobes-off & wrecked stay dark (0 emissive).
      let strobe = sculptedPose[in.car].strobe;
      let strobeRaw = select(strobe.y, strobe.x, in.ids.z == 13u);
      let strobeAlive = select(1.0, 0.0, min(min(lampDamage.x, lampDamage.y), min(lampDamage.z, lampDamage.w)) >= 0.85);
      let strobePulse = smoothstep(0.12, 0.22, strobeRaw) * clamp(strobeRaw, 0.0, 1.0) * strobeAlive;
      let strobeDrive = strobePulse * mix(1.45, 2.15, nightW);
      let strobeOptics = 0.85 + 0.30 * coreFocus + 0.25 * reflector + 0.28 * fresnel;
      let strobeRad = baseEm * strobeDrive * strobeOptics * envGain * lampGlowGain;
      em = vehiclePbrLampHdrShoulder(strobeRad, lampCeil * 0.85);
    }
  }
  return em;
}
`
