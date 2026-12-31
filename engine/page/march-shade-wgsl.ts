// Shared WGSL receiver/sampling snippets and layout constants consumed by march-shade.ts and march.ts.
// Keeping these pure string/binding definitions separate from their full WebGPU pass constructors
// prevents esbuild from pulling restir.ts, taa.ts, gtao.ts, sky-lut.ts, dynamic-shadows.ts,
// catenary-wires.ts, wand.ts, and shader-probe.ts into the initial boot bundle.

export const SHADER_PROBE_MAX_SAMPLES = 64
/** ProbeQuery uniform: 16-byte header + 64 * vec4i = 1040 bytes. */
export const SHADER_PROBE_QUERY_BYTES = 16 + SHADER_PROBE_MAX_SAMPLES * 16
/** ProbeSample storage: 8 * vec4f = 128 bytes per sample. */
export const SHADER_PROBE_SAMPLE_FLOATS = 32
export const SHADER_PROBE_SAMPLE_BYTES = SHADER_PROBE_SAMPLE_FLOATS * 4
export const SHADER_PROBE_OUT_BYTES = SHADER_PROBE_MAX_SAMPLES * SHADER_PROBE_SAMPLE_BYTES

export const SHADER_PROBE_STRUCTS_WGSL = /* wgsl */ `
struct ProbeQuery {
  count: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  coords: array<vec4i, ${SHADER_PROBE_MAX_SAMPLES}>,
}
struct ProbeSample {
  // xyz = albedo (linear RGB), w = roughness
  albedoRough: vec4f,
  // xyz = diffuse (linear RGB), w = source (0=none, 1=world, 2=sky, 3=piece-solid, 4=piece-glass, 5=hero-solid, 6=hero-glass)
  diffuseSource: vec4f,
  // xyz = clearcoat (linear RGB), w = clearcoat factor
  clearcoat: vec4f,
  // xyz = env/reflection (linear RGB), w = contactShadow (1.0 = unshadowed)
  envContact: vec4f,
  // xyz = glass transmission RGB, w = opacity (1.0 = opaque)
  transOpacity: vec4f,
  // xyz = preTonemapHdr (linear RGB), w = voidFade
  hdrVoid: vec4f,
  // x = hitFlag (>0 written), y = pieceKind, z = hero layer, w = hero subrole
  info: vec4f,
  reserved: vec4f,
}
`

export const SHADER_PROBE_FIND_WGSL = /* wgsl */ `
fn findProbeSlot(fragPos: vec2f) -> i32 {
  let px = vec2i(fragPos);
  let n = min(probeQuery.count, ${SHADER_PROBE_MAX_SAMPLES}u);
  for (var i = 0u; i < n; i++) {
    if (all(probeQuery.coords[i].xy == px)) { return i32(i); }
  }
  return -1;
}
`

export const NIGHT_SURFACE_WGSL = /* wgsl */ `
// Stretched dual-lobe specular light ribbons across wet asphalt (#1567, #2096, shared across march, ReSTIR, and lights):
// combines a narrow view-aligned wet-film mirror ribbon with a tight damp-asphalt sheen bed and soft-shoulder saturation
// so twin headlights stay crisp and separated at 16 m without clipping into a merged white bar.
// Strictly 0 on dry roads (wet == 0) and scales super-linearly from damp to soaked so daylight & dry roads stay untouched.
// The frame it stretches in comes from the face (#2648): back is the mirrored look, side the level direction the ribbon is
// narrow across. On the ground that draws it down the road toward the eye; on an upright face, down the wall.
fn wetSheenBack(rd: vec3f, n: vec3f) -> vec3f {
  let flat = n.xz * inverseSqrt(max(dot(n.xz, n.xz), 1e-6));
  return reflect(rd, select(vec3f(0.0, 1.0, 0.0), vec3f(flat.x, 0.0, flat.y), abs(n.y) < 0.5));
}
fn wetSheenSide(rd: vec3f, n: vec3f) -> vec2f {
  let flat = n.xz * inverseSqrt(max(dot(n.xz, n.xz), 1e-6));
  return select(normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0)), vec2f(flat.y, -flat.x), abs(n.y) < 0.5);
}
fn wetLightSheen(back: vec3f, side: vec2f, L: vec3f, ndh: f32, wet: f32) -> f32 {
  let off = back - L;
  let across = dot(off.xz, side);
  let across2 = across * across;
  let along2 = max(dot(off, off) - across2, 0.0);
  // 1. Tight high-energy wet-film specular ribbon stretching down the road toward the eye.
  let coreRibbon = exp(-across2 * mix(680.0, 960.0, wet) - along2 * mix(5.4, 0.78, wet));
  // 2. Tighter damp-asphalt sheen halo wrapping around the ribbon without bridging twin lamps into one bar.
  let wideSheen = exp(-across2 * 420.0 - along2 * mix(10.5, 1.9, wet));
  let wetCurve = wet * (0.36 + 0.64 * wet);
  let ndh2 = ndh * ndh;
  let ndh4 = ndh2 * ndh2;
  let ndh8 = ndh4 * ndh4;
  let lobe = (ndh8 * ndh8 * ndh8) * 0.14 + wideSheen * (0.20 + 0.20 * wet) + coreRibbon * (0.50 + 0.66 * wet);
  let raw = lobe * wetCurve * 0.60;
  return raw / (1.0 + raw * 0.38);
}
fn retroReturn(L: vec3f, rd: vec3f, n: vec3f) -> f32 {
  let facing = dot(n, L);
  let entrance = select(step(0.0, facing), smoothstep(0.04, 0.4, facing), abs(n.y) < 0.5);
  return exp((dot(L, -rd) - 1.0) * 140.0) * entrance;
}
`

export const GTAO_WGSL = /* wgsl */ `
// At grazing angles the 10 cm kerb projects to a strip narrower than
// the AO filter. Its depth neighbours are mostly the pavement and gutter.
// A vertical face above an open road sees half its hemisphere past the
// ground plane. Return to measured visibility as the face turns into view.
fn kerbVisibility(visibility: f32, facing: f32) -> f32 {
  return mix(0.5, visibility, smoothstep(0.18, 0.52, facing));
}

// The 80 cm radiance field can put a 10 cm vertical kerb inside the
// ground. Retain the sky and ground bounce there, plus local occlusion.
fn indirectWeight(distance: f32, kerbFace: bool) -> f32 {
  return select(1.0 - smoothstep(3200.0, 3900.0, distance), 0.0, kerbFace);
}

fn gtaoMultiBounce(visibility: f32, albedo: vec3f) -> vec3f {
  let a = 2.0404 * albedo - vec3f(0.3324);
  let b = -4.7951 * albedo + vec3f(0.6417);
  let c = 2.7552 * albedo + vec3f(0.6903);
  let x = clamp(visibility, 0.0, 1.0);
  return max(vec3f(x), ((x * a + b) * x + c) * x);
}
`

export const HOVER_HIGHLIGHT_WGSL = /* wgsl */ `
fn hoverHighlight(rgb: vec3f, pixel: vec4u, hover: vec4u) -> vec3f {
  let face = (hover.w >> 20u) & 7u;
  if (face == 0u || face > 6u || ((pixel.w ^ hover.w) & 0xff0000u) != 0u ||
      visSurfTag(pixel, true) != visSurfTag(hover, true)) { return rgb; }
  let axis = (face - 1u) / 2u;
  if (pixel[axis] != hover[axis]) { return rgb; }
  return mix(rgb, vec3f(0.45, 1.05, 1.35), 0.35);
}
`

export function skyLutBindings(group = 1, baseBinding = 0, shUniform = false): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var skyViewTex: texture_2d<f32>;
@group(${group}) @binding(${baseBinding + 1}) var skyViewSampler: sampler;
@group(${group}) @binding(${baseBinding + 2}) var skyAerialTex: texture_3d<f32>;
@group(${group}) @binding(${baseBinding + 3}) var skyClampSampler: sampler;
@group(${group}) @binding(${baseBinding + 4}) var<${shUniform ? 'uniform' : 'storage, read'}> skySh: array<vec4f, 9>;
`
}

export const SKY_VIEW_SAMPLE_WGSL = /* wgsl */ `
const SKY_LUT_PI: f32 = 3.14159265359;
const SKY_LUT_INV_2PI: f32 = 0.15915494309;
const SKY_LUT_HALF_PI: f32 = 1.57079632679;

// Non-linear horizon-concentrated Sky-View LUT UV parameterization (Hillaire EGSR 2020):
//   u in [0, 1]: azimuth relative to sun (0.5 = toward sun, 0/1 = anti-solar)
//   v in [0, 1]: 0.5 + 0.5 * sign(lat) * sqrt(|lat| / (pi / 2))
fn skyViewUv(rd: vec3f, sunDir: vec3f) -> vec2f {
  let d = normalize(rd);
  let sunXZ = vec2f(sunDir.x, sunDir.z);
  let sunXZLen = length(sunXZ);
  let sunFwd = select(vec2f(1.0, 0.0), sunXZ / sunXZLen, sunXZLen > 1e-5);
  let sunRight = vec2f(-sunFwd.y, sunFwd.x);
  let dXZ = vec2f(d.x, d.z);
  let dXZLen = length(dXZ);
  let az = select(0.0, atan2(dot(dXZ, sunRight), dot(dXZ, sunFwd)), dXZLen > 1e-6);
  let u = az * SKY_LUT_INV_2PI + 0.5;
  let lat = asin(clamp(d.y, -1.0, 1.0));
  let v = 0.5 + 0.5 * sign(lat) * sqrt(abs(lat) / SKY_LUT_HALF_PI);
  return vec2f(u, clamp(v, 0.0, 1.0));
}

// Samples physically scattered sky radiance from the 192 x 108 Sky-View LUT.
fn sampleSkyView(rd: vec3f, sunDir: vec3f) -> vec3f {
  let uv = skyViewUv(rd, sunDir);
  return textureSampleLevel(skyViewTex, skyViewSampler, uv, 0.0).rgb;
}

`

export const SKY_IRRADIANCE_WGSL = /* wgsl */ `
// Evaluates cosine-convolved L2 Spherical Harmonics sky irradiance E(normal) from skySh[0..8].
// Multiply by albedo / PI for physically consistent Lambertian ambient diffuse lighting.
fn evalSkyIrradianceSH(normal: vec3f) -> vec3f {
  let n = normalize(normal);
  let x = n.x;
  let y = n.y;
  let z = n.z;
  var irr = skySh[0].rgb * 0.28209479;
  irr += skySh[1].rgb * (0.48860251 * y);
  irr += skySh[2].rgb * (0.48860251 * z);
  irr += skySh[3].rgb * (0.48860251 * x);
  irr += skySh[4].rgb * (1.09254843 * x * y);
  irr += skySh[5].rgb * (1.09254843 * y * z);
  irr += skySh[6].rgb * (0.31539157 * (3.0 * z * z - 1.0));
  irr += skySh[7].rgb * (1.09254843 * x * z);
  irr += skySh[8].rgb * (0.54627422 * (x * x - y * y));
  return max(irr, vec3f(0.0));
}
`

export const SHADE_EXTRA_WGSL = /* wgsl */ `
struct ShadeVolClouds {
  uvScaleInvAlloc: vec4f,
  flags: vec4f,
  extra: vec4f,
}
struct ShadeExtra {
  // Previous frame view-projection matrix evaluated relative to the CURRENT frame's anchor.
  prevViewProj: mat4x4f,
  // x: 1.0 if prevViewProj is valid (0.0 on frame 0), y: resX, z: resY, w: pad
  info: vec4f,
  // xy: Halton(2, 3) sub-pixel jitter in render-res pixels ([-0.5, 0.5]), zw: pad
  jitter: vec4f,
  // xy: active GTAO texture size (aoW, aoH), z: 1.0 if halfRes else 0.0, w: moon disc/glint visibility (0..1)
  gtaoInfo: vec4f,
  // x: skyLutBlend (0..1), y: volCloudsActive (0/1), z: dynShadowActive (0/1), w: clusterActive (0/1)
  atmoInfo: vec4f,
  // xyz: physical unclamped unit sun direction, w: skyExposure
  skySunDir: vec4f,
  // x: overcast (0..1), y: aerialStrength (0..1), z: camAltKm, w: dayFade (0..1)
  skyOvercast: vec4f,
  // xyz: world anchor in cells (floor(eye / SIDE) * SIDE), w: pad
  anchorInfo: vec4f,
  // xy: half-res G-Buffer dims (halfW, halfH), z: giGain (0 when off), w: restirOn (1 when active)
  moonshotInfo: vec4f,
  // World-fixed pattern lattice phases at the march anchor, wrapped in f64 on the CPU (#407).
  patWet: vec4f,
  patWater0: vec4f,
  patWater1: vec4f,
  patGlint: vec4f,
  patPane: vec4f,
  patPaneS: vec4f,
  patDeep0: vec4f,
  patDeep1: vec4f,
  patDeep2: vec4f,
  patDeep3: vec4f,
  patDeep4: vec4f,
  patPuddle: vec4f,
  patRipple: vec4f,
  // Hover highlight target from wand.ts hoverUniform(hit) (all zeros = disabled).
  hover: vec4u,
  // x: visibleSkyExposure, y: reflectedSkyExposure, z: skyShExposure, w: aerialExposure (#1042).
  skyExposures: vec4f,
  // x: reflected-sky whitening (0 = off), y: Style C Bay water (0 = off), z: Style C foliage clean (0 = off), w: rain mode (-1 simple, 0 global, 1 local film).
  skyReflect: vec4f,
  // Ground trails (#1559): xy = toroidal patch origin relative to march anchor (cells), zw = wrap UV offset in [0, 1).
  trailOrigin: vec4f,
  // Ground trails (#1559): x = active (0/1), y = 1 / dim, z = epoch trailTime (s), w = snowSparkle strength (0..1).
  trailParams: vec4f,
  // Volumetric cloud composite params inlined to keep fragment uniform slots <= 12 even with probe=true (#1560).
  volClouds: ShadeVolClouds,
  // Shared 3D wind field header (#1561): xy = unit wind dir XZ, z = speed (m/s), w = gust amplitude (0..2).
  windInfo: vec4f,
  // Shared 3D wind state (#1561): x = time (s), y = prevTime (s), z = burstEnergy (0..2), w = foliageWarpScale (0..1).
  windState: vec4f,
  // Rolling volumetric cloud ground shadows (#1568): xy = f64-wrapped cloud drift phase (mod 256), z = shadowStrength (0..0.56), w = coverage (0..1).
  cloudShadow0: vec4f,
  // Rolling volumetric cloud ground shadows (#1568): x = invPatchCells, y = sunProjX, z = sunProjZ, w = cloudAltCells.
  cloudShadow1: vec4f,
  // Phase 5 (#1767) Plane 3 GPU directional cascade mip cache header: x = mipBase, y = slotMask, z = modeFlags (0..3), w = pad.
  pagedMipInfo: vec4u,
  // Phase 5 (#1767) Packed bounded .vxshader DeferredSurfaceParams (12 f32 words across 3 x vec4f).
  deferredParams0: vec4f,
  deferredParams1: vec4f,
  deferredParams2: vec4f,
}

fn cloudHash21(cell: vec2i) -> f32 {
  let w = vec2u(cell & vec2i(255));
  var h = (w.x * 73856093u) ^ (w.y * 83492791u) ^ 0x9e3779b9u;
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  return f32((h ^ (h >> 13u)) >> 8u) * (1.0 / 16777216.0);
}

fn cloudNoise2(p: vec2f) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let a = cloudHash21(i);
  let b = cloudHash21(i + vec2i(1, 0));
  let c = cloudHash21(i + vec2i(0, 1));
  let d = cloudHash21(i + vec2i(1, 1));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

// Synchronized rolling volumetric cloud ground shadow transmittance (strictly 1.0 in clear #1407 daylight or Mobile/Low).
fn evalRollingCloudGroundShadow(worldPosRel: vec3f) -> f32 {
  let strength = shadeExtra.cloudShadow0.z;
  if (strength <= 0.001) {
    return 1.0;
  }
  let invPatch = shadeExtra.cloudShadow1.x;
  let projXZ = worldPosRel.xz + shadeExtra.cloudShadow1.yz * max(shadeExtra.cloudShadow1.w - worldPosRel.y, 0.0);
  let uv = projXZ * invPatch + shadeExtra.cloudShadow0.xy;
  let n0 = cloudNoise2(uv * 2.4);
  let n1 = cloudNoise2(uv * 5.2 + vec2f(11.3, 7.7));
  let n = n0 * 0.68 + n1 * 0.32;
  let cov = shadeExtra.cloudShadow0.w;
  let thresh = mix(0.84, 0.24, cov);
  let mask = smoothstep(thresh - 0.14, thresh + 0.22, n);
  return clamp(1.0 - mask * strength, 0.35, 1.0);
}
`

export const SKY_AERIAL_WGSL = /* wgsl */ `
const SKY_AERIAL_SLICES: f32 = 32.0;
const SKY_AERIAL_MAX_KM: f32 = 32.0;

// Samples frustum-aligned Aerial Perspective (RGB = in-scattering, A = average transmittance)
// for a custom far range maxDistKm. Smoothly interpolates from (0, 0, 0, 1) within slice 0.
fn sampleAerialPerspectiveRange(uv: vec2f, distKm: f32, maxDistKm: f32) -> vec4f {
  let rangeKm = max(maxDistKm, 1e-4);
  let sliceKm = rangeKm / SKY_AERIAL_SLICES;
  let clampedDist = max(distKm, 0.0);
  if (clampedDist < sliceKm) {
    let s0 = textureSampleLevel(skyAerialTex, skyClampSampler, vec3f(uv, 0.5 / SKY_AERIAL_SLICES), 0.0);
    let w = clampedDist / sliceKm;
    return vec4f(s0.rgb * w, mix(1.0, s0.a, w));
  }
  let sliceCoord = clamp(clampedDist / rangeKm - 0.5 / SKY_AERIAL_SLICES, 0.5 / SKY_AERIAL_SLICES, 1.0 - 0.5 / SKY_AERIAL_SLICES);
  return textureSampleLevel(skyAerialTex, skyClampSampler, vec3f(uv, sliceCoord), 0.0);
}

// Samples frustum-aligned Aerial Perspective over the default 32 km range.
fn sampleAerialPerspective(uv: vec2f, distKm: f32) -> vec4f {
  return sampleAerialPerspectiveRange(uv, distKm, SKY_AERIAL_MAX_KM);
}

`

/** The sky as it is drawn, less the sun, stars and clouds: the look table's, or the painted one where there is no table.
 *  The far model's sea and hills end in it (far.ts), so it is one text for both. */
export const SKY_BASE_PHYS_WGSL = /* wgsl */ `
fn skyBasePhys(rd: vec3f) -> vec3f {
  let analytic = skyBase(rd);
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.x;
  var phys = sampleSkyView(rd, physSun) * expo;
  if (rd.y < 0.0) {
    let horiz = sampleSkyView(normalize(vec3f(rd.x, 0.015, rd.z)), physSun) * expo;
    phys = mix(phys, horiz * 0.72, clamp(-rd.y * 6.0, 0.0, 1.0));
  }
  // Soft-rolloff only extreme >3.0 linear sun-core Mie spikes so golden-hour sky keeps warm luminous glow (#810).
  phys = phys / (vec3f(1.0) + max(phys - vec3f(3.0), vec3f(0.0)) * 0.28);
  let dayFade = shadeExtra.skyOvercast.w;
  let ov = shadeExtra.skyOvercast.x;
  if (ov > 0.001) {
    let lum = dot(phys, vec3f(0.2126, 0.7152, 0.0722));
    // Cool coastal slate-blue mist sky so overcast/foggy glass reflections never read flat tan/beige.
    let grey = mix(vec3f(0.022, 0.028, 0.044), vec3f(0.50, 0.57, 0.67), dayFade);
    phys = mix(phys, mix(vec3f(lum), grey, 0.78), ov * 0.90);
  }
  let up = clamp(rd.y, 0.0, 1.0);
  let nightFloor = mix(vec3f(0.020, 0.030, 0.054), vec3f(0.004, 0.007, 0.020), pow(up, 0.55));
  phys = max(phys, nightFloor * (1.0 - dayFade * 0.92));
  return mix(analytic, phys, lutBlend);
}
`

export const SKY_LUT_WGSL = /* wgsl */ `
${SKY_VIEW_SAMPLE_WGSL}
${SKY_IRRADIANCE_WGSL}
${SKY_AERIAL_WGSL}
`

// The same directional sky fill for marched walls and fitted surfaces.
export const SURFACE_SKY_SH_WGSL = /* wgsl */ `
fn surfaceSkySH(n: vec3f) -> vec4f {
  if (shadeExtra.atmoInfo.x > 0.001 && g.day > 0.02) {
    let shRaw = evalSkyIrradianceSH(n) * (shadeExtra.skyExposures.z * 0.31830989);
    let shLum = max(dot(shRaw, vec3f(0.2126, 0.7152, 0.0722)), 1e-4);
    let aboveSh = 0.5 + 0.5 * n.y;
    let fillRef = mix(vec3f(0.12, 0.118, 0.115) * g.lightFill.a, g.lightFill.rgb, aboveSh);
    let refLum = max(dot(fillRef, vec3f(0.2126, 0.7152, 0.0722)), 1e-4);
    let shBalanced = shRaw * clamp(refLum / shLum, 0.35, 2.2);
    // Under half the sky's own hue: cool shade on walls (#2648), short of the cobalt cast; upSoft keeps shaded roads neutral (#810).
    let shToned = mix(vec3f(refLum), shBalanced, 0.45);
    let upSoft = 1.0 - 0.85 * smoothstep(0.4, 0.85, n.y);
    let shMix = shadeExtra.atmoInfo.x * g.day * (1.0 - shadeExtra.skyOvercast.x * 0.72) * 0.34 * upSoft;
    return vec4f(shToned, shMix);
  }
  return vec4f(0.0);
}
`

// Opaque walls and their fitted detail must use the same aerial exposure,
// distance and low-sun glare curve before the separate volumetric composite.
export const SURFACE_AIR_WGSL = /* wgsl */ `
// The air between the eye and a face \`dist\` cells off: rgb its light, a what is left of the face's own.
// The table holds a clean day's air, and a street of houses stood as crisp at its end as at its start, like a model of one
// (#2591). A town's air is thicker near the ground: a face half a kilometre off asks for two and a half, one at a kilometre
// for four, and far out the extra ends, so the hills over the bay stay. What a town adds is haze, which scatters all colours
// alike, so its light is greyer than the table's, or the end of a street turned sky blue.
fn cityAirKm(km: f32) -> f32 { return km + 4.5 * (1.0 - exp(-1.2 * km)) * exp(-0.04 * km); }
fn townAir(uv: vec2f, dist: f32) -> vec4f {
  let km = dist * 0.0001;
  let ap = sampleAerialPerspective(uv, cityAirKm(km));
  var light = mix(ap.rgb, vec3f(dot(ap.rgb, vec3f(0.2126, 0.7152, 0.0722))), 0.65 * exp(-0.15 * km)) * shadeExtra.skyExposures.w * shadeExtra.skyOvercast.w;
  light = light / (vec3f(1.0) + light * (0.45 + 1.35 * g.low));
  return vec4f(light, clamp(ap.a, 0.0, 1.0));
}
fn surfaceAir(col: vec3f, airColour: vec3f, rd: vec3f, dist: f32, uv: vec2f) -> vec3f {
  let apBlend = shadeExtra.atmoInfo.x * shadeExtra.skyOvercast.y;
  if (apBlend >= 0.999) {
    let ap = townAir(uv, dist);
    return col * ap.a + ap.rgb;
  }
  let hazed = mix(col, airColour, haze(rd, dist));
  if (apBlend <= 0.001) { return hazed; }
  let ap = townAir(uv, dist);
  return mix(hazed, col * ap.a + ap.rgb, apBlend);
}
fn surfaceAirLazy(col: vec3f, rd: vec3f, dist: f32, uv: vec2f) -> vec3f {
  let apBlend = shadeExtra.atmoInfo.x * shadeExtra.skyOvercast.y;
  if (apBlend >= 0.999) {
    let ap = townAir(uv, dist);
    return col * ap.a + ap.rgb;
  }
  return surfaceAir(col, hazeColour(rd), rd, dist, uv);
}
`

export function dynamicShadowBindings(group: number, startBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${startBinding}) var<uniform> dynShadow: DynShadowUniforms;
@group(${group}) @binding(${startBinding + 1}) var dynShadowTex: texture_depth_2d_array;
@group(${group}) @binding(${startBinding + 2}) var dynShadowCmp: sampler_comparison;
`
}

export const DYN_SHADOW_STRUCTS_WGSL = /* wgsl */ `
struct DynShadowCascade {
  // xyz: texel-snapped world origin (cells), w: 1.0 / radius
  originInvR: vec4f,
  // xyz: light-space right axis U, w: texelSize (cells)
  axisUTexel: vec4f,
  // xyz: light-space up axis V, w: 1.0 / (2.0 * depthHalf)
  axisVInvDepth: vec4f,
  // xyz: light-space toward-sun axis S, w: depthHalf (cells)
  axisSDepthHalf: vec4f,
}

struct DynShadowUniforms {
  // x: active (1.0 active, 0.0 empty), y: resolution, z: invResolution, w: cascadeBlendFraction
  params: vec4f,
  // xyz: unit sun direction (toward sun), w: pcfRadiusTexels
  sunPcf: vec4f,
  // x: normalBiasBase (texels), y: normalBiasSlope (texels), z: depthBiasTexels, w: outerFadeFraction
  biasParams: vec4f,
  cascades: array<DynShadowCascade, 2>,
}
`

export const DYNAMIC_SHADOW_WGSL = /* wgsl */ `
${DYN_SHADOW_STRUCTS_WGSL}

// Deterministic 4-tap rotated-grid PCF offsets (N-Queens pattern; world-stable across camera moves).
const DYN_SHADOW_PCF = array<vec2f, 4>(
  vec2f(-0.375, -0.875),
  vec2f( 0.875, -0.375),
  vec2f(-0.875,  0.375),
  vec2f( 0.375,  0.875),
);

fn dynShadowProject(c: DynShadowCascade, worldPos: vec3f) -> vec3f {
  let rel = worldPos - c.originInvR.xyz;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let depth = (c.axisSDepthHalf.w - dot(rel, c.axisSDepthHalf.xyz)) * c.axisVInvDepth.w;
  return vec3f(ndcX * 0.5 + 0.5, 0.5 - ndcY * 0.5, depth);
}

fn dynShadowSampleCascade(layer: i32, worldPos: vec3f, worldNormal: vec3f) -> f32 {
  let c = dynShadow.cascades[layer];
  let ndotl = clamp(dot(worldNormal, dynShadow.sunPcf.xyz), 0.0, 1.0);
  let sinTheta = sqrt(max(1.0 - ndotl * ndotl, 0.0));
  let texelSize = c.axisUTexel.w;
  let nOffset = texelSize * (dynShadow.biasParams.x + dynShadow.biasParams.y * sinTheta);
  let biasedPos = worldPos + worldNormal * nOffset;
  let proj = dynShadowProject(c, biasedPos);
  let depthBias = texelSize * dynShadow.biasParams.z * c.axisVInvDepth.w;
  let refDepth = proj.z - depthBias;
  if (refDepth <= 0.0 || refDepth >= 1.0) {
    return 1.0;
  }
  let invRes = dynShadow.params.z;
  let pcfStep = dynShadow.sunPcf.w * invRes;
  let uvMin = vec2f(invRes * 0.5);
  let uvMax = vec2f(1.0 - invRes * 0.5);
  var sum = 0.0;
  for (var i = 0u; i < 4u; i = i + 1u) {
    let uv = clamp(proj.xy + DYN_SHADOW_PCF[i] * pcfStep, uvMin, uvMax);
    sum += textureSampleCompareLevel(dynShadowTex, dynShadowCmp, uv, layer, refDepth);
  }
  return sum * 0.25;
}

fn sampleDynamicSunShadow(worldPos: vec3f, worldNormal: vec3f) -> f32 {
  if (dynShadow.params.x < 0.5 || dynShadow.sunPcf.y <= 0.005) {
    return 1.0;
  }
  let margin = max(dynShadow.sunPcf.w + 1.0, 2.0) * dynShadow.params.z;
  let edge = 1.0 - margin;
  let blendStart = max(0.0, edge - dynShadow.params.w);

  let rel0 = worldPos - dynShadow.cascades[0].originInvR.xyz;
  let ext0 = max(abs(dot(rel0, dynShadow.cascades[0].axisUTexel.xyz)), abs(dot(rel0, dynShadow.cascades[0].axisVInvDepth.xyz))) * dynShadow.cascades[0].originInvR.w;
  if (ext0 <= blendStart) {
    return dynShadowSampleCascade(0, worldPos, worldNormal);
  }

  let rel1 = worldPos - dynShadow.cascades[1].originInvR.xyz;
  let ext1 = max(abs(dot(rel1, dynShadow.cascades[1].axisUTexel.xyz)), abs(dot(rel1, dynShadow.cascades[1].axisVInvDepth.xyz))) * dynShadow.cascades[1].originInvR.w;
  if (ext1 >= edge) {
    return 1.0;
  }

  var vis = 1.0;
  if (ext0 < edge) {
    let s0 = dynShadowSampleCascade(0, worldPos, worldNormal);
    let s1 = dynShadowSampleCascade(1, worldPos, worldNormal);
    vis = mix(s0, s1, smoothstep(blendStart, edge, ext0));
  } else {
    vis = dynShadowSampleCascade(1, worldPos, worldNormal);
  }

  let fadeStart = max(0.0, edge - dynShadow.biasParams.w);
  if (ext1 > fadeStart) {
    vis = mix(vis, 1.0, smoothstep(fadeStart, edge, ext1));
  }
  return vis;
}
`

const WIRE_SHADOW_UNIFORM_FLOATS = 44 // 176 bytes (3 header vec4 + 2 cascades * 4 vec4, 16-byte aligned)
export const WIRE_SHADOW_UNIFORM_BYTES = WIRE_SHADOW_UNIFORM_FLOATS * 4

export function wireShadowBindings(group: number, startBinding = 9): string {
  return /* wgsl */ `
@group(${group}) @binding(${startBinding}) var<uniform> wireShadow: WireShadowUniforms;
@group(${group}) @binding(${startBinding + 1}) var wireShadowTex: texture_2d_array<f32>;
@group(${group}) @binding(${startBinding + 2}) var wireShadowSamp: sampler;
`
}

export function groundTrailBindings(group = 3, texBinding = 15, sampBinding = 16): string {
  return /* wgsl */ `
@group(${group}) @binding(${texBinding}) var groundTrailTex: texture_2d<f32>;
@group(${group}) @binding(${sampBinding}) var groundTrailSamp: sampler;
`
}

// Rolling 64 m x 64 m toroidal 2D ground-trail surface shading (#1559):
//   - Soft ground (sand, dirt/mud, snow, grass): 1-step parallax recess, 4-tap finite-difference indented normal,
//     cavity darkening + ambient occlusion, subtle displaced rim highlight, and snow crystal sparkle suppression.
//   - Hard surfaces (sidewalk concrete, asphalt, stone, brick, wood): drying wet footprints/tire tracks with glossy
//     sheen + porous darkening, plus mud and combat-blood stains that dry and fade cleanly back to baseline.
// Single-exit helper (no early returns, no dynamic local arrays) for fast WebKit Metal AGX compilation (#431).
export const GROUND_TRAIL_WGSL = /* wgsl */ `
struct GroundTrailEval {
  albedo: vec3f,
  n: vec3f,
  rough: f32,
  ao: f32,
  mirror: f32,
  sparkle: f32,
  wet: f32,
}

fn trailSnowHash(c: vec2i) -> f32 {
  var h = (bitcast<u32>(c.x) * 0x8da6b343u) ^ (bitcast<u32>(c.y) * 0xd8163841u) ^ 0x9e3779b9u;
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) * (1.0 / 16777215.0);
}

// The four texels bilinear filtering would blend at \`uv\`, each faded by its own stamp's age, then blended (#1668).
// \`a4\` is \`textureGather(3, ...)\` at \`uv\` (the stamp times). Gather order: (u0, v1), (u1, v1), (u1, v0), (u0, v0).
struct TrailTap { indent: f32, indentRaw: f32, wet: f32, mud: f32, blood: f32 }

fn trailTap(uv: vec2f, a4: vec4f) -> TrailTap {
  let f = fract(uv / shadeExtra.trailParams.y - 0.5);
  let wb = vec4f((1.0 - f.x) * f.y, f.x * f.y, f.x * (1.0 - f.y), (1.0 - f.x) * (1.0 - f.y));
  let live = select(vec4f(0.0), vec4f(1.0), a4 > vec4f(0.001));
  let age = max(vec4f(0.0), vec4f(shadeExtra.trailParams.z) - a4);
  let r4 = textureGather(0, groundTrailTex, groundTrailSamp, uv);
  let g4 = textureGather(1, groundTrailTex, groundTrailSamp, uv);
  let b4 = textureGather(2, groundTrailTex, groundTrailSamp, uv);
  let indentF = live * (1.0 - smoothstep(vec4f(45.0), vec4f(75.0), age));
  let wetF = live * (1.0 - smoothstep(vec4f(4.0), vec4f(24.0), age));
  let stainF = live * (1.0 - smoothstep(vec4f(18.0), vec4f(55.0), age));
  return TrailTap(
    dot(wb, r4 * indentF),
    dot(wb, r4 * live),
    dot(wb, g4 * wetF),
    dot(wb, max(b4, vec4f(0.0)) * stainF),
    dot(wb, max(-b4, vec4f(0.0)) * stainF),
  );
}

fn trailIndent(uv: vec2f) -> f32 {
  let a4 = textureGather(3, groundTrailTex, groundTrailSamp, uv);
  if (max(max(a4.x, a4.y), max(a4.z, a4.w)) <= 0.001) {
    return 0.0;
  }
  let f = fract(uv / shadeExtra.trailParams.y - 0.5);
  let wb = vec4f((1.0 - f.x) * f.y, f.x * f.y, f.x * (1.0 - f.y), (1.0 - f.x) * (1.0 - f.y));
  let live = select(vec4f(0.0), vec4f(1.0), a4 > vec4f(0.001));
  let age = max(vec4f(0.0), vec4f(shadeExtra.trailParams.z) - a4);
  let r4 = textureGather(0, groundTrailTex, groundTrailSamp, uv);
  let indentF = live * (1.0 - smoothstep(vec4f(45.0), vec4f(75.0), age));
  return dot(wb, r4 * indentF);
}

fn evalGroundTrail(
  p: vec3f,
  n: vec3f,
  rd: vec3f,
  albedoIn: vec3f,
  roughIn: f32,
  stuff: u32,
  ci: u32,
  hitT: f32,
) -> GroundTrailEval {
  var out = GroundTrailEval(albedoIn, n, roughIn, 1.0, 0.0, 0.0, 0.0);
  let upOk = n.y > 0.5 && stuff != 5u && stuff != 11u && stuff != 15u;
  let lum = dot(albedoIn, vec3f(0.2126, 0.7152, 0.0722));
  let isSnow = upOk && ((stuff == 4u && (ci == 1u || ci == 2u || ci == 3u || ci == 166u || (lum > 0.42 && albedoIn.b >= albedoIn.r * 0.88))) || (stuff == 14u && ci == 1u));
  let isSoft = upOk && (stuff == 4u || stuff == 1u || stuff == 3u || isSnow);
  var indentVal = 0.0;

  if (upOk && shadeExtra.trailParams.x > 0.5) {
    let local = p.xz - shadeExtra.trailOrigin.xy;
    let edgeDist = min(min(local.x, 640.0 - local.x), min(local.y, 640.0 - local.y));
    let edgeFade = smoothstep(4.0, 44.0, edgeDist);
    if (edgeFade > 0.001) {
      let uv = local * (1.0 / 640.0) + shadeExtra.trailOrigin.zw;
      // Every texel fades by its own stamp's age before the four are filtered (#1668): a newer stamp beside an older
      // one never re-ages the older one's rim, and the rim of a fresh print never borrows empty ground's age.
      let a4 = textureGather(3, groundTrailTex, groundTrailSamp, uv);
      let stampT = max(max(a4.x, a4.y), max(a4.z, a4.w));
      if (stampT > 0.001) {
        let c0 = trailTap(uv, a4);
        // The fade of the indentation under this pixel, weighted by how deep each texel's print is.
        let indentFade = select(0.0, c0.indent / max(c0.indentRaw, 1e-4), c0.indentRaw > 1e-4) * edgeFade;

        var uvS = uv;
        var c = c0;
        if (isSoft && indentFade > 0.001 && c0.indentRaw > 0.002) {
          let pDistFade = 1.0 - smoothstep(140.0, 320.0, hitT);
          let viewSlope = rd.xz / max(-rd.y, 0.42);
          let pDepth = select(0.42, 0.56, isSnow || stuff == 4u);
          uvS = uv + viewSlope * (c0.indentRaw * indentFade * pDepth * (1.0 / 640.0) * pDistFade);
          c = trailTap(uvS, textureGather(3, groundTrailTex, groundTrailSamp, uvS));
        }

        if (isSoft && indentFade > 0.001) {
          let du = shadeExtra.trailParams.y;
          let hL = trailIndent(uvS - vec2f(du, 0.0));
          let hR = trailIndent(uvS + vec2f(du, 0.0));
          let hD = trailIndent(uvS - vec2f(0.0, du));
          let hU = trailIndent(uvS + vec2f(0.0, du));
          let hMax = max(c.indent, max(max(hL, hR), max(hD, hU)));
          if (hMax > 0.002) {
            let softScale = select(1.0, 0.62, stuff == 3u);
            let distN = 1.0 - smoothstep(180.0, 420.0, hitT);
            let nGain = select(1.90, 2.30, isSnow || stuff == 4u) * softScale * edgeFade * distN;
            let gx = (hR - hL) * nGain;
            let gz = (hU - hD) * nGain;
            var bent = normalize(vec3f(n.x + gx, n.y, n.z + gz));
            let ndv = dot(bent, -rd);
            if (ndv < 0.06) {
              let baseNdv = dot(n, -rd);
              let keepF = clamp((baseNdv - 0.06) / max(baseNdv - ndv, 1e-4), 0.0, 1.0);
              bent = normalize(mix(n, bent, keepF));
            }
            out.n = bent;
            indentVal = clamp(c.indent * edgeFade * softScale, 0.0, 1.0);
            let rim = max(0.0, (hL + hR + hD + hU) * 0.25 - c.indent) * edgeFade * softScale;
            if (isSnow) {
              // Compressed snow darkens subtly toward cool ice-blue and smooths slightly.
              out.albedo = out.albedo * mix(vec3f(1.0), vec3f(0.74, 0.83, 0.96), indentVal * 0.56);
              out.albedo = out.albedo * (1.0 + rim * 0.05);
              out.rough = mix(out.rough, 0.52, indentVal * 0.45);
              out.ao = 1.0 - indentVal * 0.28;
            } else {
              // Compressed sand/dirt/mud/grass shows damp/packed cavity darkening and a subtle displaced lip.
              out.albedo = out.albedo * (1.0 - indentVal * 0.34) * (1.0 + rim * 0.06);
              out.rough = mix(out.rough, max(0.45, out.rough * 0.82), indentVal * 0.35);
              out.ao = 1.0 - indentVal * 0.36;
            }
          }
        }

        let wet = clamp(c.wet * edgeFade, 0.0, 1.0);
        let mud = clamp(c.mud * edgeFade, 0.0, 1.0);
        let blood = clamp(c.blood * edgeFade, 0.0, 1.0);
        out.wet = wet;

        if (wet > 0.004) {
          let wetDark = select(0.32, 0.44, stuff == 7u || stuff == 4u || stuff == 1u);
          out.albedo = out.albedo * (1.0 - wet * wetDark);
          out.rough = mix(out.rough, 0.12, wet * 0.86);
          out.mirror = max(out.mirror, wet * 0.24);
        }
        if (mud > 0.004) {
          let mudCol = vec3f(0.072, 0.048, 0.028) * mix(1.0, 0.56, wet);
          let mudMix = mud * select(0.78, 0.62, stuff == 6u);
          out.albedo = mix(out.albedo, mudCol, mudMix);
          out.rough = mix(out.rough, mix(0.92, 0.26, wet), mud * 0.80);
        }
        if (blood > 0.004) {
          let bloodCol = mix(vec3f(0.115, 0.012, 0.008), vec3f(0.245, 0.014, 0.010), wet);
          out.albedo = mix(out.albedo, bloodCol, clamp(blood * 0.92, 0.0, 0.95));
          out.rough = mix(out.rough, mix(0.78, 0.22, wet), blood * 0.85);
          out.mirror = max(out.mirror, blood * wet * 0.09);
        }
      }
    }
  }

  // Sunlit snow micro-crystal sparkle on untouched snow, cleanly suppressed inside compressed footprints/ruts.
  if (isSnow && shadeExtra.trailParams.w > 0.01 && hitT < 240.0) {
    let distSpark = 1.0 - smoothstep(45.0, 220.0, hitT);
    let suppress = 1.0 - smoothstep(0.06, 0.42, indentVal);
    let anchorWrap = (vec2i(shadeExtra.anchorInfo.xz) & vec2i(1023)) * 4;
    let wCell = (vec2i(floor(p.xz * 4.0)) + anchorWrap) & vec2i(4095);
    let viewBucket = vec2i(floor(rd.xz * 9.0));
    let h0 = trailSnowHash(wCell + viewBucket * vec2i(37, 53));
    let h1 = trailSnowHash((wCell >> vec2u(1u)) + viewBucket * vec2i(17, 29));
    let glint = smoothstep(0.955, 0.996, h0) * (0.55 + 0.45 * h1);
    out.sparkle = glint * distSpark * suppress * shadeExtra.trailParams.w * 1.45;
  }

  return out;
}
`

export const WIRE_SHADOW_STRUCTS_WGSL = /* wgsl */ `
struct WireShadowCascade {
  // xyz: texel-snapped cascade origin relative to active anchor (cells), w: 1.0 / radius
  originInvR: vec4f,
  // xyz: light-space right axis U, w: texelSize (cells)
  axisUTexel: vec4f,
  // xyz: light-space up axis V, w: 1.0 / (2.0 * depthHalf)
  axisVInvDepth: vec4f,
  // xyz: light-space toward-sun axis S, w: depthHalf (cells)
  axisSDepthHalf: vec4f,
}

struct WireShadowUniforms {
  // x: activeStrength (0..1, 0 = disabled), y: resolution, z: invResolution, w: cascadeBlendFraction
  params: vec4f,
  // xyz: unit sun direction (toward sun), w: opticalStrength
  sunInfo: vec4f,
  // x: pcfRadiusTexels, y: outerFadeFraction, z: minVisFloor, w: rayPenumbraSlope
  filterParams: vec4f,
  cascades: array<WireShadowCascade, 2>,
}
`

export const WIRE_SHADOW_WGSL = /* wgsl */ `
${WIRE_SHADOW_STRUCTS_WGSL}

fn wireShadowSampleCascade(layer: i32, posRel: vec3f, worldNormal: vec3f) -> f32 {
  let c = wireShadow.cascades[layer];
  let rel = (posRel + worldNormal * 0.15) - c.originInvR.xyz;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let surfS = dot(rel, c.axisSDepthHalf.xyz);
  let uvCenter = vec2f(ndcX * 0.5 + 0.5, 0.5 - ndcY * 0.5);
  let invRes = wireShadow.params.z;
  let pcfStep = wireShadow.filterParams.x * invRes * select(1.0, 0.65, layer > 0);
  let uvMin = vec2f(invRes * 0.5);
  let uvMax = vec2f(1.0 - invRes * 0.5);

  let t0 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f(-0.375, -0.875) * pcfStep, uvMin, uvMax), layer, 0.0);
  let t1 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f( 0.875, -0.375) * pcfStep, uvMin, uvMax), layer, 0.0);
  let t2 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f(-0.875,  0.375) * pcfStep, uvMin, uvMax), layer, 0.0);
  let t3 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f( 0.375,  0.875) * pcfStep, uvMin, uvMax), layer, 0.0);
  let sumCov = t0.x + t1.x + t2.x + t3.x;
  let sumWS = t0.y + t1.y + t2.y + t3.y;

  var vis = 1.0;
  if (sumCov > 0.002) {
    let cov = sumCov * 0.25;
    let wireS = sumWS / sumCov;
    let rayDist = wireS - surfS;
    let downSun = smoothstep(1.0, 6.0, rayDist);
    let distAtten = 1.0 / (1.0 + max(rayDist - 50.0, 0.0) * wireShadow.filterParams.w);
    let farRayFade = 1.0 - smoothstep(550.0, 950.0, rayDist);
    let tau = cov * downSun * distAtten * farRayFade * wireShadow.params.x * wireShadow.sunInfo.w;
    vis = clamp(exp(-tau), wireShadow.filterParams.z, 1.0);
  }
  return vis;
}

fn sampleCatenaryWireShadow(posRel: vec3f, worldNormal: vec3f) -> f32 {
  var vis = 1.0;
  if (wireShadow.params.x > 0.001 && wireShadow.sunInfo.y > 0.03) {
    let margin = max(wireShadow.filterParams.x + 1.0, 2.5) * wireShadow.params.z;
    let edge = 1.0 - margin;
    let blendStart = max(0.0, edge - wireShadow.params.w);
    let rel0 = posRel - wireShadow.cascades[0].originInvR.xyz;
    let ext0 = max(abs(dot(rel0, wireShadow.cascades[0].axisUTexel.xyz)), abs(dot(rel0, wireShadow.cascades[0].axisVInvDepth.xyz))) * wireShadow.cascades[0].originInvR.w;
    if (ext0 <= blendStart) {
      vis = wireShadowSampleCascade(0, posRel, worldNormal);
    } else {
      let rel1 = posRel - wireShadow.cascades[1].originInvR.xyz;
      let ext1 = max(abs(dot(rel1, wireShadow.cascades[1].axisUTexel.xyz)), abs(dot(rel1, wireShadow.cascades[1].axisVInvDepth.xyz))) * wireShadow.cascades[1].originInvR.w;
      if (ext1 < edge) {
        if (ext0 < edge) {
          let s0 = wireShadowSampleCascade(0, posRel, worldNormal);
          let s1 = wireShadowSampleCascade(1, posRel, worldNormal);
          vis = mix(s0, s1, smoothstep(blendStart, edge, ext0));
        } else {
          vis = wireShadowSampleCascade(1, posRel, worldNormal);
        }
        let fadeStart = max(0.0, edge - wireShadow.filterParams.y);
        if (ext1 > fadeStart) {
          vis = mix(vis, 1.0, smoothstep(fadeStart, edge, ext1));
        }
      }
    }
  }
  return vis;
}
`

export const CLUSTER_X = 16
export const CLUSTER_Y = 9
export const CLUSTER_Z = 24
export const CLUSTER_COUNT = CLUSTER_X * CLUSTER_Y * CLUSTER_Z
export const MAX_CLUSTER_LIGHTS = 512
export const GOBO_ATLAS_LAYERS = 8
export const DEFAULT_CLUSTER_Z_NEAR = 5.0
export const DEFAULT_CLUSTER_Z_FAR = 4000.0

export function depthToClusterZ(
  linearDepth: number,
  zNear = DEFAULT_CLUSTER_Z_NEAR,
  zFar = DEFAULT_CLUSTER_Z_FAR,
): number {
  if (linearDepth <= zNear) return 0
  if (linearDepth >= zFar) return CLUSTER_Z - 1
  const scale = CLUSTER_Z / Math.log(zFar / zNear)
  const slice = Math.floor(Math.log(linearDepth / zNear) * scale)
  return Math.max(0, Math.min(CLUSTER_Z - 1, slice))
}

export function clusterZToDepth(
  slice: number,
  zNear = DEFAULT_CLUSTER_Z_NEAR,
  zFar = DEFAULT_CLUSTER_Z_FAR,
): number {
  return zNear * Math.pow(zFar / zNear, slice / CLUSTER_Z)
}

export function clusterLightsBindings(group = 1, baseBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var<uniform> clusterParams: ClusterParams;
@group(${group}) @binding(${baseBinding + 1}) var<storage, read> clusterLights: array<ClusterLight>;
@group(${group}) @binding(${baseBinding + 2}) var<storage, read> clusterGrid: array<ClusterCell>;
@group(${group}) @binding(${baseBinding + 3}) var<storage, read> clusterLightIndices: array<u32>;
`
}

export function clusterGoboBindings(group = 2, baseBinding = 4): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var<storage, read> clusterGobos: array<ClusterGobo>;
@group(${group}) @binding(${baseBinding + 1}) var clusterGoboAtlas: texture_2d_array<f32>;
@group(${group}) @binding(${baseBinding + 2}) var clusterGoboSampler: sampler;
`
}

export const CLUSTER_SHARED_STRUCTS_WGSL = /* wgsl */ `
struct ClusterParams {
  // xyz: anchor-relative camera eye (cells), w: tanHalf
  eyeTanHalf: vec4f,
  // xyz: unit camera forward, w: aspect
  fwdAspect: vec4f,
  // xyz: unit camera right, w: zNear (cells)
  rightNear: vec4f,
  // xyz: unit camera up, w: zFar (cells)
  upFar: vec4f,
  // x: zScale = CLUSTER_Z / log(zFar / zNear), y: 1 / CLUSTER_X, z: 1 / CLUSTER_Y, w: f32(CLUSTER_Z)
  sliceParams: vec4f,
  // x: active lightCount, y: maxLightsPerCluster, z: indexPoolCapacity, w: clusterCount
  counts: vec4u,
  // x: CLUSTER_X, y: CLUSTER_Y, z: CLUSTER_Z, w: pad
  dims: vec4u,
}

struct ClusterLight {
  // xyz: anchor-relative world position (cells), w: radius (cells)
  posRange: vec4f,
  // rgb: linear HDR radiance, w: spotCosOuter (< -1.5 for omnidirectional point light)
  colorType: vec4f,
  // xyz: unit spot direction (world space), w: spotCosInner
  dirInner: vec4f,
  // x: sourceRadius (cells), y: shadowId / occludeFlag, z: kind, w: flags / pad
  extra: vec4f,
}

struct ClusterCell {
  offset: u32,
  count: u32,
}
`

/**
 * Where a local light's diffuse starts to be held back, and how hard (`compressLocalLightHdr`). One owner: the shop fronts'
 * trim (lights.ts `localIrradiance`) and a bridge's far lamps (march/span-light.ts) stop where the wall behind them does.
 */
export const LOCAL_DIFFUSE_KNEE = 0.55
export const LOCAL_DIFFUSE_SLOPE = 0.5

/**
 * Shared energy-conserving GGX + multiscattering local-light BRDF, unified attenuation, dual-lobe
 * spot cone, and separated diffuse/specular HDR soft-shoulder compression (#1492).
 *
 * Parameterized by `prefix` so `CLUSTER_LIGHTS_WGSL` / `restir.ts` (`prefix = ''`) and `lights.ts`
 * `localLightsEval()` (`prefix = 'll_'`) share one single source of truth without WGSL symbol
 * collisions when combined in the same shader module (`march-shade.ts`, `lights-cluster-live.mjs`).
 *
 * Light scale matches `shadePbrAo` (`march.ts`): irradiance/PI units so diffuse uses `kD * diffPow`
 * and specular uses `F * (D * Vis) * PI * specEnergy * msComp * ndl`, with highlight soft-shoulder
 * limiting kept strictly outside the BRDF in `compressLocalLightHdr`.
 */
export function localPbrGgxWgsl(prefix = ''): string {
  const p = prefix
  return /* wgsl */ `
const ${p}LOCAL_PBR_PI: f32 = 3.14159265359;

// Analytic Turquin multiscattering energy compensation fitted directly to height-correlated Smith GGX
// directional albedo E_ss(NdotV, roughness) across r in [0.045, 1.0], NdotV in [0.1, 1.0] (max white-furnace
// error 4.1%, zero LUT). Returns 1 + f0 * k_ms where k_ms = max(0, (1 - E_ss) / E_ss).
fn ${p}ggxMultiScatterComp(NdotV: f32, roughness: f32, f0: vec3f) -> vec3f {
  let r = clamp(roughness, 0.045, 1.0);
  let a = r * r;
  let a2 = a * a;
  let m = clamp(NdotV, 0.05, 1.0);
  let m2 = m * m;
  let om = 1.0 - m;
  let kms = max(0.0,
    -0.20457 * a
    - 0.06374 * a2
    + 2.46716 * a * m
    + 0.80472 * a2 * m
    - 2.69148 * a * m2
    + 1.91704 * a2 * m2
    + 0.36474 * r * om * om * om);
  return vec3f(1.0) + f0 * kms;
}

// Unified dry GGX specular balance shared across uniform, clustered, and ReSTIR paths (#1492).
// Under 0 it is no beam but a dull lamp (lights.ts addSpot): how much less of its glint a face shows.
fn ${p}localLightSpecBoost(focus: f32) -> f32 {
  return mix(1.0, 1.25, clamp(focus, 0.0, 1.0)) + min(focus, 0.0);
}

// Unified wet-asphalt sheen scale shared across uniform, clustered, and ReSTIR paths (#2096).
// Keeps focused twin headlights (focus = 1) from clipping into a white bar on soaked asphalt while boosting
// saturated crimson taillights/brakes & streetlamps (focus = 0) consistently across all three lighting paths.
fn ${p}wetLightSpecScale(focus: f32) -> f32 {
  return mix(1.85, 0.56, clamp(focus, 0.0, 1.0));
}

// Unified smooth windowed inverse-square attenuation matching lights.ts dHalf^2 radiance calibration:
//   att = saturate(1 - (d / range)^4)^2 / (max(dHalf, 1)^2 + d^2)
fn ${p}localLightAttenuation(d2: f32, r2: f32, dHalf: f32) -> f32 {
  let norm2 = d2 / max(r2, 1e-4);
  if (norm2 >= 1.0) { return 0.0; }
  let win = 1.0 - norm2 * norm2;
  let dh = max(dHalf, 1.0);
  return (win * win) / (dh * dh + d2);
}

// Unified smooth dual-lobe spotlight cone (focus = 0 smooth cone, focus = 1 automotive dual-lobe headlight).
fn ${p}localLightSpot(L: vec3f, spotDir: vec3f, cosOuter: f32, cosInner: f32, focus: f32) -> f32 {
  if (cosOuter <= -1.5) { return 1.0; }
  let cosA = dot(-L, spotDir);
  if (cosA <= cosOuter) { return 0.0; }
  let u = clamp((cosA - cosOuter) / max(cosInner - cosOuter, 0.001), 0.0, 1.0);
  let cone = u * u * (3.0 - 2.0 * u);
  return mix(cone, cone * (0.38 + 0.62 * cone * cone), max(focus, 0.0));
}

struct ${p}LocalGgxBrdf {
  // Albedo-demodulated diffuse transfer factor (multiply by albedo * rad).
  diffFactor: vec3f,
  // Full RGB specular + optional clearcoat transfer factor (multiply by rad).
  specFactor: vec3f,
  // Half-vector dot product N.H for wetLightSheen reuse.
  ndh: f32,
}

// Energy-conserving Trowbridge-Reitz GGX + height-correlated Smith visibility + Schlick Fresnel
// + analytic multiscattering compensation, aligned to shadePbrAo's light scale (#1492; single-exit for Metal).
fn ${p}evalLocalGgxBrdf(
  N: vec3f,
  V: vec3f,
  L: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  clearcoat: f32,
) -> ${p}LocalGgxBrdf {
  var diffF = vec3f(0.0);
  var specF = vec3f(0.0);
  var ndhOut = 0.0;
  let ndlRaw = dot(N, L);
  if (ndlRaw > -0.04) {
    let ndl = max(ndlRaw, 0.0);
    // Grazing retro-scatter exponent (0.72) preserves calibrated low-mounted headlight pools on flat asphalt.
    let diffPow = pow(ndl, 0.72);
    let m = clamp(metallic, 0.0, 1.0);
    let r = clamp(roughness, 0.045, 1.0);
    let specEnergy = mix(1.0 - 0.78 * r * r, 1.0, m);
    if (ndl <= 0.0) {
      diffF = vec3f((1.0 - m) * diffPow);
    } else {
      let ndv = max(dot(N, V), 1e-3);
      let hRaw = L + V;
      let hLen2 = dot(hRaw, hRaw);
      let H = select(N, hRaw * inverseSqrt(max(hLen2, 1e-10)), hLen2 > 1e-10);
      let ndh = max(dot(N, H), 0.0);
      let vdh = max(dot(V, H), 0.0);
      ndhOut = ndh;

      let a = r * r;
      let a2 = a * a;
      let dDen = ndh * ndh * (a2 - 1.0) + 1.0;
      let D = a2 / max(${p}LOCAL_PBR_PI * dDen * dDen, 1e-12);
      let gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
      let gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
      let Vis = 0.5 / max(gv + gl, 1e-7);
      let dv = min(D * Vis, 1e6);

      let f0 = mix(vec3f(0.04), albedo, m);
      let omV = 1.0 - vdh;
      let omV2 = omV * omV;
      let omV5 = omV2 * omV2 * omV;
      let F = f0 + (vec3f(1.0) - f0) * omV5;
      let kD = (vec3f(1.0) - F * specEnergy) * (1.0 - m);
      let msComp = ${p}ggxMultiScatterComp(ndv, r, f0);
      diffF = kD * diffPow;
      specF = F * (dv * ${p}LOCAL_PBR_PI * specEnergy * ndl) * msComp;

      if (clearcoat > 0.05) {
        // Automotive clearcoat GGX lobe (roughness 0.08, dielectric F0 = 0.04).
        let ac2 = 0.00004096;
        let cdDen = ndh * ndh * (ac2 - 1.0) + 1.0;
        let cD = ac2 / max(${p}LOCAL_PBR_PI * cdDen * cdDen, 1e-12);
        let cGv = ndl * sqrt(ndv * ndv * (1.0 - ac2) + ac2);
        let cGl = ndv * sqrt(ndl * ndl * (1.0 - ac2) + ac2);
        let cVis = 0.5 / max(cGv + cGl, 1e-7);
        let cDv = min(cD * cVis, 1e6);
        let cF = 0.04 + 0.96 * omV5;
        specF += vec3f(cF * cDv * ${p}LOCAL_PBR_PI * ndl * clearcoat * 0.55);
      }
    }
  }
  return ${p}LocalGgxBrdf(diffF, specF, ndhOut);
}

// Separated diffuse & specular HDR soft-shoulder compression (#1492):
//   - Replaces the old 0.645 hard ceiling (rawSum / (1 + max(peak - 0.12, 0) * 1.55)) that crushed
//     headlight/taillight/neon speculars far below the night bloom threshold (1.10 / 0.65 = 1.69 linear).
//   - Diffuse stays lossless up to LOCAL_DIFFUSE_KNEE (0.55 linear) and rolls off by LOCAL_DIFFUSE_SLOPE (0.50) toward
//     2.0 linear, so 4 times the light reads 1.8 times as bright (1.0 -> 0.82, 4.0 -> 1.47) and lamp and shop pools keep
//     their shape (#2648; 0.26 and 0.88 gave 1.5 times). It passes the night bloom threshold only from about 7.9 linear.
//   - Specular scales uniformly by peak ratio (exact chromaticity preservation for crimson/neon/boost) while
//     applying a soft-shoulder for low-saturation white/warm-white speculars (knee 1.55, slope 0.24 -> preserves
//     dry front road & streetlamp illumination while capping soaked wet headlight glare) and keeping high-saturation
//     colored speculars lossless up to 1.80 -> ceiling 7.14 (#1492, #2096).
fn ${p}compressLocalLightHdr(diffRgb: vec3f, specRgb: vec3f) -> vec3f {
  let d = max(diffRgb, vec3f(0.0));
  let s = max(specRgb, vec3f(0.0));
  let dPeak = max(d.r, max(d.g, d.b));
  let sPeak = max(s.r, max(s.g, s.b));
  let sMin = min(s.r, min(s.g, s.b));
  let sSat = select(0.0, (sPeak - sMin) / max(sPeak, 1e-4), sPeak > 1e-4);
  let sKnee = mix(1.55, 1.80, sSat);
  let sSlope = mix(0.24, 0.14, sSat);
  let dOut = d / (1.0 + max(dPeak - ${LOCAL_DIFFUSE_KNEE.toFixed(2)}, 0.0) * ${LOCAL_DIFFUSE_SLOPE.toFixed(2)});
  let sOut = s / (1.0 + max(sPeak - sKnee, 0.0) * sSlope);
  return dOut + sOut;
}
`
}

export const CLUSTER_LIGHTS_WGSL = /* wgsl */ `
${CLUSTER_SHARED_STRUCTS_WGSL}
${localPbrGgxWgsl('')}

const CLUSTER_PI: f32 = 3.14159265359;
const CLUSTER_INV_PI: f32 = 0.31830988618;

// Logarithmic depth -> Z-slice index in [0, CLUSTER_Z - 1]. Exact match with TS depthToClusterZ.
fn depthToClusterZ(linearDepth: f32) -> u32 {
  let zNear = clusterParams.rightNear.w;
  let zFar = clusterParams.upFar.w;
  if (linearDepth <= zNear) { return 0u; }
  if (linearDepth >= zFar) { return clusterParams.dims.z - 1u; }
  let slice = floor(log(linearDepth / zNear) * clusterParams.sliceParams.x);
  return u32(clamp(slice, 0.0, f32(clusterParams.dims.z - 1u)));
}

// Exact inverse of depthToClusterZ: depth (cells) of slice boundary in [0, CLUSTER_Z].
fn clusterZToDepth(slice: f32) -> f32 {
  let zNear = clusterParams.rightNear.w;
  let zFar = clusterParams.upFar.w;
  return zNear * pow(zFar / zNear, slice / clusterParams.sliceParams.w);
}

// Screen UV in [0, 1]^2 (top-left origin) and positive linear depth -> (cx, cy, cz).
fn clusterCoordFor(uv: vec2f, linearDepth: f32) -> vec3u {
  let cx = u32(clamp(floor(uv.x * f32(clusterParams.dims.x)), 0.0, f32(clusterParams.dims.x - 1u)));
  let cy = u32(clamp(floor(uv.y * f32(clusterParams.dims.y)), 0.0, f32(clusterParams.dims.y - 1u)));
  let cz = depthToClusterZ(linearDepth);
  return vec3u(cx, cy, cz);
}

// Flat 3D cluster index for screen UV in [0, 1]^2 and positive linear depth (cells).
fn clusterIndexFor(uv: vec2f, linearDepth: f32) -> u32 {
  let c = clusterCoordFor(uv, linearDepth);
  return (c.z * clusterParams.dims.y + c.y) * clusterParams.dims.x + c.x;
}

// Single-light energy-conserving multiscattering GGX + Schlick Fresnel + unified distance windowing:
//   att = pow(saturate(1 - (d/r)^4), 2) / (max(dHalf, 1)^2 + d^2)
fn evalClusterLightGGX(
  light: ClusterLight,
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
) -> vec3f {
  let toL = light.posRange.xyz - worldPos;
  let d2 = dot(toL, toL);
  let radius = max(light.posRange.w, 1e-4);
  let r2 = radius * radius;
  if (d2 <= 1e-8 || d2 >= r2) { return vec3f(0.0); }

  let invD = inverseSqrt(d2);
  let L = toL * invD;
  let NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) { return vec3f(0.0); }

  let spot = localLightSpot(L, light.dirInner.xyz, light.colorType.w, light.dirInner.w, light.extra.w);
  if (spot <= 0.0) { return vec3f(0.0); }

  let att = localLightAttenuation(d2, r2, light.extra.x);

  let NdotV = max(dot(N, V), 1e-4);
  let hRaw = L + V;
  let hLen = length(hRaw);
  let H = select(N, hRaw / hLen, hLen > 1e-5);
  let NdotH = max(dot(N, H), 0.0);
  let VdotH = max(dot(V, H), 0.0);

  let r = clamp(roughness, 0.045, 1.0);
  let alpha = r * r;
  let a2 = alpha * alpha;

  // Trowbridge-Reitz GGX normal distribution
  let denomD = NdotH * NdotH * (a2 - 1.0) + 1.0;
  let D = a2 / max(CLUSTER_PI * denomD * denomD, 1e-12);

  // Height-correlated Smith-GGX visibility (G / (4 * NdotV * NdotL))
  let visV = NdotL * sqrt(NdotV * NdotV * (1.0 - a2) + a2);
  let visL = NdotV * sqrt(NdotL * NdotL * (1.0 - a2) + a2);
  let Vis = 0.5 / max(visV + visL, 1e-7);

  // Schlick Fresnel with dielectric F0 = 0.04 + analytic multiscattering compensation
  let m = clamp(metallic, 0.0, 1.0);
  let f0 = mix(vec3f(0.04), albedo, m);
  let oneMinusVH = 1.0 - VdotH;
  let f2 = oneMinusVH * oneMinusVH;
  let F = f0 + (vec3f(1.0) - f0) * (f2 * f2 * oneMinusVH);
  let msComp = ggxMultiScatterComp(NdotV, r, f0);

  // Energy-conserving Lambertian diffuse + multiscattering microfacet specular
  let kD = (vec3f(1.0) - F) * (1.0 - m);
  let diffuse = kD * albedo * CLUSTER_INV_PI;
  let specular = (D * Vis) * F * msComp;

  let radiance = light.colorType.rgb * (att * spot);
  return (diffuse + specular) * radiance * NdotL;
}

// Evaluates all clustered lights affecting the 3D frustum cluster at (uv, linearDepth).
fn evalClusteredLightsGGX(
  worldPos: vec3f,
  normal: vec3f,
  viewDir: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  uv: vec2f,
  linearDepth: f32,
) -> vec3f {
  if (clusterParams.counts.x == 0u || linearDepth <= 0.0 || linearDepth > clusterParams.upFar.w) {
    return vec3f(0.0);
  }
  let idx = clusterIndexFor(uv, linearDepth);
  let cell = clusterGrid[idx];
  if (cell.count == 0u) {
    return vec3f(0.0);
  }
  let N = normalize(normal);
  let V = normalize(viewDir);
  var sum = vec3f(0.0);
  let endIdx = min(cell.offset + cell.count, clusterParams.counts.z);
  for (var i = cell.offset; i < endIdx; i++) {
    let lightIdx = clusterLightIndices[i];
    sum += evalClusterLightGGX(clusterLights[lightIdx], worldPos, N, V, albedo, roughness, metallic);
  }
  return sum;
}
`

export const CLUSTER_GOBO_WGSL = /* wgsl */ `
struct ClusterGobo {
  // xyz: world-space projector up axis (orienting headlight cutoff / cinema horizon), w: tanHalfSpread (0 = no gobo)
  upSpread: vec4f,
  // x: gobo atlas layer (1..7, 0 = none), y: aspect (width / height), z: strength (0..1), w: phase rotation (rad)
  projection: vec4f,
}

// Projects worldPos into the light's oriented gobo plane and returns linear RGB transmittance from clusterGoboAtlas.
fn sampleClusterGobo(light: ClusterLight, gobo: ClusterGobo, worldPos: vec3f) -> vec3f {
  var tint = vec3f(1.0);
  let layerF = gobo.projection.x;
  let tanHalf = gobo.upSpread.w;
  let strength = clamp(gobo.projection.z, 0.0, 1.0);
  if (layerF >= 0.5 && tanHalf > 1e-4 && strength > 1e-3) {
    let fromL = worldPos - light.posRange.xyz;
    let d2 = dot(fromL, fromL);
    if (d2 > 1e-6) {
      let dir = fromL * inverseSqrt(d2);
      let fwd = normalize(light.dirInner.xyz);
      let zProj = dot(dir, fwd);
      if (zProj <= 1e-4) {
        tint = mix(vec3f(1.0), vec3f(0.0), strength);
      } else {
        let refUp = gobo.upSpread.xyz;
        let altUp = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(fwd.y) > 0.95);
        let rawR = cross(fwd, refUp);
        let right = normalize(select(cross(fwd, altUp), rawR, dot(rawR, rawR) > 1e-6));
        let up = cross(right, fwd);

        let aspect = max(gobo.projection.y, 0.1);
        var px = dot(dir, right) / (zProj * tanHalf * aspect);
        var py = dot(dir, up) / (zProj * tanHalf);

        let angle = gobo.projection.w;
        if (abs(angle) > 1e-4) {
          let ca = cos(angle);
          let sa = sin(angle);
          let rx = px * ca - py * sa;
          let ry = px * sa + py * ca;
          px = rx;
          py = ry;
        }

        let gUv = vec2f(px * 0.5 + 0.5, 0.5 - py * 0.5);
        let inX = smoothstep(0.0, 0.04, gUv.x) * (1.0 - smoothstep(0.96, 1.0, gUv.x));
        let inY = smoothstep(0.0, 0.04, gUv.y) * (1.0 - smoothstep(0.96, 1.0, gUv.y));
        let edgeMask = inX * inY;
        let layer = clamp(i32(round(layerF)), 0, ${GOBO_ATLAS_LAYERS - 1});
        let texRgb = textureSampleLevel(
          clusterGoboAtlas,
          clusterGoboSampler,
          clamp(gUv, vec2f(0.0), vec2f(1.0)),
          layer,
          0.0,
        ).rgb;
        tint = mix(vec3f(1.0), texRgb * edgeMask, strength);
      }
    }
  }
  return tint;
}

// Single-light GGX PBR direct illumination modulated by its projected textured gobo pattern.
fn evalClusterLightGoboGGX(
  light: ClusterLight,
  gobo: ClusterGobo,
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
) -> vec3f {
  let base = evalClusterLightGGX(light, worldPos, N, V, albedo, roughness, metallic);
  if (dot(base, vec3f(1.0)) <= 1e-6 || gobo.projection.x < 0.5) {
    return base;
  }
  return base * sampleClusterGobo(light, gobo, worldPos);
}

// Evaluates all clustered lights in the pixel's 3D frustum cluster with textured gobo projection.
fn evalClusteredLightsGoboGGX(
  worldPos: vec3f,
  normal: vec3f,
  viewDir: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  uv: vec2f,
  linearDepth: f32,
) -> vec3f {
  if (clusterParams.counts.x == 0u || linearDepth <= 0.0 || linearDepth > clusterParams.upFar.w) {
    return vec3f(0.0);
  }
  let idx = clusterIndexFor(uv, linearDepth);
  let cell = clusterGrid[idx];
  if (cell.count == 0u) {
    return vec3f(0.0);
  }
  let N = normalize(normal);
  let V = normalize(viewDir);
  var sum = vec3f(0.0);
  let endIdx = min(cell.offset + cell.count, clusterParams.counts.z);
  for (var i = cell.offset; i < endIdx; i++) {
    let lightIdx = clusterLightIndices[i];
    sum += evalClusterLightGoboGGX(
      clusterLights[lightIdx],
      clusterGobos[lightIdx],
      worldPos,
      N,
      V,
      albedo,
      roughness,
      metallic,
    );
  }
  return sum;
}
`

/**
 * Style C Bay water reflection range (#1288), one owner for march-shade.ts (inline mirrors) and march-trace.ts (split
 * mirrors). Distances in 10 cm cells. A tall thing far off (a Bay Bridge tower 1.5-2.5 km away) is seen in water close
 * to the eye, so it is the reflected ray's length (`hit*`, `farHit.t`) that must reach it, not only the water's
 * distance (`dist*`, `hit.t`). The default look keeps its own numbers (6000 / 1800..5600 / 2400..7200 / 64 steps).
 */
export const BAY_WATER_REFL = {
  /** Water nearer than this asks for a traced reflection (default 6000; was 14500 under Style C before #1288). */
  askEnd: 26000,
  /** The traced reflection fades into the sky's over the water's distance from the eye (was 3500..13500). */
  distFrom: 6000,
  distEnd: 24000,
  /** ...and over the reflected ray's length (was 3500..12000, which lost every tower past 1.2 km). */
  hitFrom: 12000,
  hitEnd: 34000,
  /** March steps a water reflection may take (was 64). */
  stepCap: 96,
  /** Occluded (darker than sky) reflections are pulled toward their own colour by `occludedNear` within ~30 m... */
  occludedNear: 0.36,
  /** ...rising to `occludedFar` past ~120 m (of the water's or the reflected thing's distance, whichever is greater)... */
  occludedFar: 0.62,
  occludedFrom: 300,
  occludedTo: 1200,
  /** ...and fading out where traced reflections end (was 3200..12500 on the water's distance alone). */
  occludedFadeFrom: 18000,
  occludedFadeTo: 26000,
} as const

/** A WGSL f32 literal. */
export const wgslF32 = (n: number): string => (Number.isInteger(n) ? `${n}.0` : `${n}`)

/**
 * Which level faces of the WATER kind are water (#2356). The survey's seawall caps carry the kind too, from just over the
 * sea to 4.5 m above it, and are concrete. A pool somebody built is marked `POLISHED` (kinds.rs): it is water at any
 * height, and stiller than the Bay. `over` is in cells over the sea.
 */
export const WATER_FACE_WGSL = /* wgsl */ `
fn builtWater(kind: u32) -> bool { return (kind & 128u) != 0u; }
fn waterFace(kind: u32, over: f32) -> bool { return over <= 0.5 || over >= 45.0 || builtWater(kind); }
fn stillWater(kind: u32, n: vec3f) -> vec3f { return select(n, normalize(vec3f(n.x * 0.3, n.y, n.z * 0.3)), builtWater(kind)); }
`

// Shared Style C Bay water normal, crest height, and footprint-filtered sparkle helper (#1159).
// Interpolated into both march-shade.ts (shading + inline reflections) and march-trace.ts (split reflections)
// so both paths trace the exact same perturbed water surface.
export const BAY_WATER_NORMAL_WGSL = /* wgsl */ `${WATER_FACE_WGSL}
struct StyleCWaterSurface {
  normal: vec3f,
  crest: f32,
  spark: f32,
}

// Analytic value + gradient of the anchor-wrapped 2D value noise (one 4-corner hash instead of 3 finite-diff taps).
fn styleCNoiseGrad(p: vec2f) -> vec3f {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let du = 6.0 * f * (1.0 - f);
  let a = hash2i(i0);
  let b = hash2i(vec2i(i1.x, i0.y));
  let c = hash2i(vec2i(i0.x, i1.y));
  let d = hash2i(i1);
  let val = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  let gx = mix(b - a, d - c, u.y) * du.x;
  let gy = mix(c - a, d - b, u.x) * du.y;
  return vec3f(val, gx, gy);
}

fn styleCNoiseVal(p: vec2f) -> f32 {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2i(i0), hash2i(vec2i(i1.x, i0.y)), u.x), mix(hash2i(vec2i(i0.x, i1.y)), hash2i(i1), u.x), u.y);
}

fn evalStyleCWater(p: vec3f, baseN: vec3f, dist: f32) -> StyleCWaterSurface {
  // Style C (#1159): fine-scale cross-rotated broadband chop spectrum (0.19 m to 1.5 m across 6 integer-rotated
  // mod-2048-preserving analytic noise octaves on CPU f64-wrapped anchor lattices). Stays strictly in crisp fine
  // chop (zero 10-30 m coarse lanes/blotches, zero 4:1 parallel ribbons, zero sine-wave dot grids) while keeping
  // gentle fine surface variation visible in distant Bay openings (pier-day under bridge and skyline-day).
  let pxSpan = max(dist, 1.0) * g.pixel;
  // Calm far water smoothly from near chop down to ~7-9 gentle ripples under the bridge without flattening to a solid strip.
  let distCalm = mix(0.18, 1.0, 1.0 - smoothstep(1800.0, 4800.0, dist));
  let midF = (1.0 - smoothstep(10.0, 52.0, pxSpan)) * distCalm;
  let chopF = (1.0 - smoothstep(3.0, 14.0, pxSpan)) * distCalm;
  let fineF = 1.0 - smoothstep(1.0, 6.5, pxSpan);
  let microF = 1.0 - smoothstep(0.45, 2.8, pxSpan);

  let q0 = p.xz * 0.047 + shadeExtra.patDeep0.zw;
  let q1 = p.xz * 0.11 + shadeExtra.patWater0.xy;
  let q2 = p.xz * 0.19 + shadeExtra.patDeep2.zw;
  let q3 = p.xz * 0.37 + shadeExtra.patWater1.xy;

  // Six cross-rotated fine octaves (1.51 m, 0.95 m, 0.95 m cross-angled, 0.41 m, 0.37 m, 0.19 m) with gentle domain warp.
  // Skip high-frequency octaves cleanly once their screen-footprint fade hits zero (bit-exact on mid/far Bay water).
  var n0 = vec3f(0.5, 0.0, 0.0);
  var n1 = vec3f(0.5, 0.0, 0.0);
  if (midF > 0.0 || chopF > 0.0 || fineF > 0.0) {
    n0 = styleCNoiseGrad(vec2f(q0.x + q0.y, q0.x - q0.y) + vec2f(1.3, 4.7));
    n1 = styleCNoiseGrad(vec2f(q0.x * 2.0 + q0.y, -q0.x + q0.y * 2.0) + vec2f(6.1, 2.3) + n0.yz * (0.28 * midF));
  }
  var n2 = vec3f(0.5, 0.0, 0.0);
  if (chopF > 0.0 || fineF > 0.0) {
    n2 = styleCNoiseGrad(vec2f(q0.x - q0.y * 2.0, q0.x * 2.0 + q0.y) + vec2f(3.7, 8.2) + n1.yz * (0.26 * chopF));
  }
  var n3 = vec3f(0.5, 0.0, 0.0);
  var n4 = vec3f(0.5, 0.0, 0.0);
  if (fineF > 0.0 || microF > 0.0) {
    n3 = styleCNoiseGrad(vec2f(q1.x * 2.0 - q1.y, q1.x + q1.y * 2.0) + vec2f(5.4, 1.9) + n2.yz * (0.24 * fineF));
    n4 = styleCNoiseGrad(vec2f(q2.x + q2.y, q2.x - q2.y) + vec2f(2.9, 7.1) + n3.yz * (0.20 * fineF));
  }

  // Un-rotate each octave's analytic gradient back to world xz (exact transpose M^T).
  let g0 = vec2f(n0.y + n0.z, n0.y - n0.z) * (0.075 * midF);
  let g1 = vec2f(2.0 * n1.y - n1.z, n1.y + 2.0 * n1.z) * (0.048 * midF);
  let g2 = vec2f(n2.y + 2.0 * n2.z, -2.0 * n2.y + n2.z) * (0.046 * chopF);
  let g3 = vec2f(2.0 * n3.y + n3.z, -n3.y + 2.0 * n3.z) * (0.040 * fineF);
  let g4 = vec2f(n4.y + n4.z, n4.y - n4.z) * (0.045 * microF);
  let grad = g0 + g1 + g2 + g3 + g4;

  // Crisp fine crest field across near, mid, and far Bay without any macro lane/stripe scaling.
  let v0 = (n0.x - 0.5) * midF;
  let v1 = (n1.x - 0.5) * midF;
  let v2 = (n2.x - 0.5) * chopF;
  let v3 = (n3.x - 0.5) * fineF;
  let v4 = (n4.x - 0.5) * fineF;
  let crestRaw = v0 * 0.76 + v1 * 0.72 + v2 * 0.68 + v3 * 0.62 + v4 * 0.45;

  // Tight, crisp, separated pinpoint sparkles on sunlit fine ripple peaks (#1288).
  let wM = (1.0 - smoothstep(2.8, 4.75, pxSpan)) * distCalm;
  let wA = 1.0 - smoothstep(1.0, 1.86, pxSpan);
  let wB = 1.0 - smoothstep(0.8, 1.43, pxSpan);
  let wC = 1.0 - smoothstep(0.5, 0.95, pxSpan);
  var sparkRaw = 0.0;
  if (wM > 0.0 || wA > 0.0 || wB > 0.0) {
    let nearSlope = length(g2 + g3 + g4);
    let sM = select(0.5, styleCNoiseVal(vec2f(q0.x - q0.y * 2.0, q0.x * 2.0 + q0.y) + vec2f(9.1, 0.6)), wM > 0.0);
    let sA = select(0.5, styleCNoiseVal(vec2f(q2.x + q2.y, q2.x - q2.y) + vec2f(6.3, 2.2)), wA > 0.0);
    let sB = select(0.5, styleCNoiseVal(vec2f(q1.x * 3.0 - q1.y, q1.x + q1.y * 3.0) + vec2f(0.8, 5.6)), wB > 0.0);
    let n5x = select(0.5, styleCNoiseVal(vec2f(q3.x + q3.y, q3.x - q3.y) + vec2f(4.2, 6.5)), wC > 0.0);
    let pMidSpark = mix(0.5, sM, wM);
    let pNearSpark = mix(0.5, sA, wA) * 0.40 + mix(0.5, sB, wB) * 0.34 + mix(0.5, n5x, wC) * 0.26;
    let gm = smoothstep(0.65, 0.81, pMidSpark);
    let gn = smoothstep(0.59, 0.73, pNearSpark);
    let glintMid = gm * gm * wM;
    let glintNear = gn * gn * max(wA, wB);
    let crestTip = smoothstep(0.05, 0.34, v1 * 0.45 + v2 * 0.60 + v3 * 0.70 + v4 * 0.60);
    sparkRaw = max(glintNear, glintMid * 0.85) * (0.35 + 0.65 * smoothstep(0.03, 0.16, nearSlope)) * (0.25 + 0.75 * crestTip);
  }

  var out: StyleCWaterSurface;
  out.normal = normalize(baseN + vec3f(-grad.x, 0.0, -grad.y));
  out.crest = clamp(crestRaw * 1.15, -1.0, 1.0);
  out.spark = smoothstep(0.16, 0.56, sparkRaw);
  return out;
}
`

/**
 * Modular soft-voxel foliage cluster shading & wind-rippled fabric awning helpers (#1561).
 * Uses wrapped integer cell coordinates (& 2047) so SF world coordinates stay bit-exact in f32
 * with zero texture or storage bindings added to march-shade.ts.
 */
export const FOLIAGE_SHADE_WGSL = /* wgsl */ `
struct FoliageDetail {
  normal: vec3f,
  albedoMul: vec3f,
  dapple: f32,
  roughDelta: f32,
}

fn leafHash3(c: vec3i) -> f32 {
  let w = vec3u(c & vec3i(2047));
  var h = (w.x * 0x8da6b343u) ^ (w.y * 0xd8163841u) ^ (w.z * 0x9e3779b1u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}

fn leafSmooth3Val(p: vec3f) -> f32 {
  let i = vec3i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let n00 = mix(leafHash3(i), leafHash3(i + vec3i(1, 0, 0)), u.x);
  let n10 = mix(leafHash3(i + vec3i(0, 1, 0)), leafHash3(i + vec3i(1, 1, 0)), u.x);
  let n01 = mix(leafHash3(i + vec3i(0, 0, 1)), leafHash3(i + vec3i(1, 0, 1)), u.x);
  let n11 = mix(leafHash3(i + vec3i(0, 1, 1)), leafHash3(i + vec3i(1, 1, 1)), u.x);
  return mix(mix(n00, n10, u.y), mix(n01, n11, u.y), u.z);
}

fn leafSmooth3Grad(p: vec3f) -> vec4f {
  let i = vec3i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let du = 6.0 * f * (1.0 - f);
  let n000 = leafHash3(i);
  let n100 = leafHash3(i + vec3i(1, 0, 0));
  let n010 = leafHash3(i + vec3i(0, 1, 0));
  let n110 = leafHash3(i + vec3i(1, 1, 0));
  let n001 = leafHash3(i + vec3i(0, 0, 1));
  let n101 = leafHash3(i + vec3i(1, 0, 1));
  let n011 = leafHash3(i + vec3i(0, 1, 1));
  let n111 = leafHash3(i + vec3i(1, 1, 1));
  let k0 = n000;
  let k1 = n100 - n000;
  let k2 = n010 - n000;
  let k3 = n001 - n000;
  let k4 = n000 - n100 - n010 + n110;
  let k5 = n000 - n010 - n001 + n011;
  let k6 = n000 - n100 - n001 + n101;
  let k7 = -n000 + n100 + n010 - n110 + n001 - n101 - n011 + n111;
  let val = k0 + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y + k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z;
  let gx = du.x * (k1 + k4 * u.y + k6 * u.z + k7 * u.y * u.z);
  let gy = du.y * (k2 + k5 * u.z + k4 * u.x + k7 * u.z * u.x);
  let gz = du.z * (k3 + k6 * u.x + k5 * u.y + k7 * u.x * u.y);
  return vec4f(val, gx, gy, gz);
}

// Breaks the rigid 10 cm cube look of voxel foliage into soft dappled leaf clusters with
// sunlit olive tips, deeper emerald interior pockets, and subtle wind-driven leaf shimmer.
// Single-exit for fast Apple Silicon Metal compilation.
fn evalLeafClusterDetail(
  fineCell: vec3i,
  qc: vec3f,
  baseN: vec3f,
  rd: vec3f,
  dist: f32,
  hasWarpMeta: bool,
  warpN: vec3f,
  windInfo: vec4f,
  windState: vec4f,
) -> FoliageDetail {
  var out: FoliageDetail;
  out.normal = baseN;
  out.albedoMul = vec3f(1.0);
  out.dapple = 0.5;
  out.roughDelta = 0.0;

  let fade = 1.0 - smoothstep(180.0, 620.0, dist);
  if (fade > 0.005) {
    let wrapped = vec3f(fineCell & vec3i(2047)) + clamp(qc, vec3f(0.0), vec3f(1.0));
    let t = windState.x;
    let windSpd = clamp(windInfo.z * 0.08 + windState.z * 0.5, 0.12, 1.5);
    let shimmerPhase = dot(wrapped.xz, windInfo.xy) * 0.22 - t * (1.8 + windSpd * 1.4);
    let shimmer = sin(shimmerPhase + wrapped.y * 0.35) * (0.08 + 0.10 * windSpd);

    // Multi-scale dappled leaf-cluster waves (coarse 45 cm bough lobes + fine 14 cm leaf tufts with analytic gradient).
    let pCoarse = wrapped * 0.24 + vec3f(windInfo.x * shimmer, 0.0, windInfo.y * shimmer);
    let pFine = wrapped * 0.72 + vec3f(0.0, shimmer * 0.6, 0.0);
    let c0 = leafSmooth3Val(pCoarse);
    let fg = leafSmooth3Grad(pFine);
    let f0 = fg.x;
    let fx = fg.y * 0.35;
    let fy = fg.z * 0.35;
    let fz = fg.w * 0.35;

    let dapple = clamp(c0 * 0.58 + f0 * 0.42, 0.0, 1.0);
    // Start from ray-warped smooth cluster normal when available, otherwise tilt gently outward/upward.
    var candN = baseN;
    if (hasWarpMeta && dot(warpN, warpN) > 0.5) {
      candN = normalize(mix(baseN, warpN, 0.78 * fade));
    }
    // Perturb with fine leaf-tuft normal facets + subtle upward crown puff to dissolve flat cube faces.
    let tuftGrad = vec3f(fx, fy * 0.85 + 0.08, fz) * (1.35 * fade);
    let flutterTilt = vec3f(windInfo.x, 0.25, windInfo.y) * (shimmer * 0.45 * fade);
    candN = normalize(candN + tuftGrad + flutterTilt);
    // Prevent grazing normal inversions relative to the view ray.
    let ndv = dot(candN, -rd);
    if (ndv < 0.12) {
      let baseNdv = dot(baseN, -rd);
      let keepFrac = clamp((baseNdv - 0.12) / max(baseNdv - ndv, 1e-4), 0.0, 1.0);
      candN = normalize(mix(baseN, candN, keepFrac));
    }

    // Subtle organic chlorophyll variation: warm sunlit yellow-green tips vs cooler deep-leaf pockets.
    // Calibrated tightly around 1.0 mean luminance to preserve #1407's vibrant SF daylight palette.
    let tipTint = mix(vec3f(0.90, 0.94, 0.88), vec3f(1.10, 1.06, 0.92), smoothstep(0.22, 0.82, dapple));
    out.normal = candN;
    out.albedoMul = mix(vec3f(1.0), tipTint, 0.72 * fade);
    out.dapple = dapple;
    out.roughDelta = (0.5 - dapple) * 0.14 * fade;
  }
  return out;
}

// Subtle cloth ripple normal perturbation for thin overhead storefront awnings (#1561).
fn evalAwningWindNormal(
  fineCell: vec3i,
  qc: vec3f,
  baseN: vec3f,
  rd: vec3f,
  dist: f32,
  windInfo: vec4f,
  windState: vec4f,
) -> vec3f {
  var outN = baseN;
  let fade = 1.0 - smoothstep(140.0, 420.0, dist);
  if (fade > 0.005) {
    let wrapped = vec3f(fineCell & vec3i(2047)) + clamp(qc, vec3f(0.0), vec3f(1.0));
    let spd = clamp(windInfo.z * 0.12 + windState.z * 0.65, 0.15, 1.8);
    let t = windState.x;
    let phase = dot(wrapped.xz, windInfo.xy) * 0.48 - t * (3.2 + spd * 2.1);
    let crossP = dot(wrapped.xz, vec2f(-windInfo.y, windInfo.x)) * 0.35 + t * 1.4;
    let wave = cos(phase) * (0.09 + 0.08 * spd) + sin(crossP) * 0.04;
    var cand = normalize(baseN + vec3f(windInfo.x * wave, wave * 0.45, windInfo.y * wave) * fade);
    if (dot(cand, -rd) < 0.08) {
      cand = baseN;
    }
    outN = cand;
  }
  return outN;
}
`
