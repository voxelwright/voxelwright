// WGSL every march pass shares: the Globals uniform, screen, noise, fog, the sun's maps, glass, edits, air and light (#1603).
import { MAX_LEVELS, NEON_LIGHTS, EDITS } from './config.ts'
import { SUN_AROUND, SUN_TILE, SUN_SIDE } from '../sun.ts'
import { glassClassWgsl } from '../march-trace.ts'
import { SPAN_STRUCT } from './span.ts'
import { SPAN_LIT_STRUCT } from './span-light.ts'
import { NIGHT_GLOW, NIGHT_RAIN_GLOW, NIGHT_GLOW_PALE, CITY_GLOW, CITY_GLOW_FALL, NIGHT_LIFT, NIGHT_LIFT_FALLOFF, NIGHT_LIFT_PAINT, NIGHT_LIFT_PAINT_FALLOFF, NIGHT_LIFT_RED_LESS, NIGHT_LIFT_SHELTERED, NIGHT_LIFT_UP, NIGHT_LIFT_WALL, STORM_SKY_FALL, STORM_SKY_HIGH, STORM_SKY_LOW } from '../style.ts'
import { GI_SKY_GAIN } from '../gi/sample.ts'
import { SHOP_WINDOWS } from '../storefront-layout.ts'
import { UPPER_WINDOW_SEED_WGSL, UPPER_WINDOW_CI_MIN } from '../upper-window.ts'

/** The view, the boxes and the sun's maps as the shaders are told them. */
export const GLOBALS = /* wgsl */ `
struct Level {
  boxMin: vec3f, scale: f32,
  boxSize: vec3f, roof: f32,
  // reach: march/globals.ts reachWord (#1616), the whole box behind whole, for the march alone (march-trace reachOf).
  wrap: vec3u, reach: u32,
  cells: vec3i, pad2: i32,
  roofs: vec4f,
}
struct Globals {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, time: f32,
  forward: vec3f, levels: u32,
  sun: vec3f, flags: u32,
  res: vec2f, most: u32, sea: f32,
  pixel: f32, detail: f32, day: f32, low: f32,
  sunU: vec3f, sunFar: f32,
  sunV: vec3f, sunMaps: u32,
  level: array<Level, ${MAX_LEVELS}>,
  sunLevel: array<SunLevel, ${MAX_LEVELS}>,
  lightSun: vec4f, lightFill: vec4f, skyZenith: vec4f, skyHorizon: vec4f, skyHorizonSun: vec4f, cloudTint: vec4f, cloudTintSun: vec4f,
  weather: vec4f,
  starts: vec4f,
  air: vec4f,
  fog: vec4f,
  fogTint: vec4f,
  beacon: array<Beacon, 8>,
  moon: vec4f,
  portal: vec4f,
  neon: array<Neon, ${NEON_LIGHTS}>,
  // x: visibleSkyGain, y: reflectedSkyGain, z: skyShGain, w: hazeGain (#1042).
  skyGain: vec4f,
  span: Span,
  spanLit: SpanLit,
}
${SPAN_STRUCT}${SPAN_LIT_STRUCT}struct Beacon { at: vec4f, span: vec4f, colour: vec4f, more: vec4f }
struct Neon { base: vec4f, cyan: vec4f, red: vec4f, top: vec4f, chase: vec4u }
struct SunLevel { base: vec2f, pad: vec2f, drawn0: vec4u, drawn1: vec4u }
`

/**
 * The window screen (#450, eggs.ts): a small picture the city's lit windows show, as if every pane were a pixel of
 * one screen the size of the view.
 */
export const SCREEN = /* wgsl */ `
fn screenAt(uv: vec2f) -> vec4f {
  if (g.air.z <= 0.0 || any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) { return vec4f(0.0); }
  return textureLoad(screen, vec2i(uv * vec2f(textureDimensions(screen))), 0) * g.air.z;
}
`

export const THIN = (1 / 280).toFixed(6)

/** A quick number for a place on a plane, and a smooth noise of them: the clouds', the fog's (FOG) and the far model's fog. */
export const NOISE = /* wgsl */ `
fn hash2i(c: vec2i) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 83492791u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
fn noise2(p: vec2f) -> f32 {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2i(i0), hash2i(vec2i(i1.x, i0.y)), u.x), mix(hash2i(vec2i(i0.x, i1.y)), hash2i(i1), u.x), u.y);
}
`

export const FOG = /* wgsl */ `
fn fogged(rd: vec3f, dist: f32) -> vec2f {
  var t0 = 0.0;
  var t1 = dist;
  let ax = vec2f(g.fog.w, g.fogTint.a);
  if (abs(rd.x) > 1e-5) {
    var meet = (g.fog.z - g.eye.x) / rd.x;
    let z = (g.eye.z + rd.z * meet + ax.y) * 0.00035;
    meet = (g.fog.z + (noise2(vec2f(z, g.time * 0.01)) - 0.5) * 2400.0 - g.eye.x) / rd.x;
    if (rd.x > 0.0) { t1 = min(t1, meet); } else { t0 = max(t0, meet); }
  } else if (g.eye.x > g.fog.z) { return vec2f(0.0); }
  if (t1 <= t0) { return vec2f(0.0); }
  var top = g.sea + g.fog.y;
  var lump = 0.5;
  if (abs(rd.y) > 1e-4) {
    let at = (g.eye.xz + rd.xz * clamp((top - g.eye.y) / rd.y, 0.0, 2e5) + ax) * 0.0006 + vec2f(g.time * 0.006, g.time * 0.002);
    lump = noise2(at) * 0.7 + noise2(at * 3.1) * 0.3;
    top += (lump - 0.5) * 700.0;
  }
  let ya = g.eye.y + rd.y * t0;
  let yb = g.eye.y + rd.y * t1;
  let span = t1 - t0;
  var under = 0.0;
  if (abs(yb - ya) < 0.01) { under = select(0.0, span, ya < top); }
  else {
    let c = clamp((top - ya) / (yb - ya), 0.0, 1.0);
    under = span * select(1.0 - c, c, yb > ya);
    if (ya < top && yb < top) { under = span; }
    if (ya >= top && yb >= top) { under = 0.0; }
  }
  let y1 = max(ya, top) - top;
  let y2 = max(yb, top) - top;
  let e1 = exp(-y1 * ${THIN});
  var over = (span - under) * e1;
  if (abs(y2 - y1) > 0.5) { over = (span - under) * (e1 - exp(-y2 * ${THIN})) / ((y2 - y1) * ${THIN}); }
  return vec2f(1.0 - exp(-min(g.fog.x * (under + over), 30.0)), lump);
}
fn inFog(col: vec3f, rd: vec3f, dist: f32) -> vec3f {
  let fog = fogged(rd, dist);
  let over = smoothstep(0.0, 600.0, g.eye.y - g.sea - g.fog.y);
  return mix(col, g.fogTint.rgb * (1.0 + over * (0.08 + 0.36 * (fog.y - 0.35))), fog.x);
}
`

/**
 * A wall asked of a map two or more levels coarser than its own cells (after a jump, before its own tiles are drawn) must
 * not shade itself (#1867). A reconstruction's coarse cell is filled when any part of it is, so it stands out past the
 * fine wall by up to the rest of a coarse cell along each axis: `sunProud`, in texels of the coarse map. The map keeps
 * where each sun line leaves the last solid thing, so a tap shades only if its blocker stands further off the wall's
 * plane than that (`slope` follows the plane from tap to tap). The point itself is not moved: a ledge's shadow stays
 * where it falls. One level coarser the usual offset is enough, and keeps more of the thin trim's shade. 0: not such a wall.
 */
export const SUN_PROUD = /* wgsl */ `
fn sunProud(n: vec3f, finer: f32) -> f32 {
  return select(0.0, (1.0 - finer) * (abs(n.x) + abs(n.z)) + 0.05, finer < 0.4 && abs(n.y) < 0.5 && dot(n, n) > 0.5);
}
`

export const sunlitText = (marks: boolean) => /* wgsl */ `${SUN_PROUD}
fn sunlit(p: vec3f, n: vec3f, level: u32) -> f32 {
  return sunlitPlane(p, n, level, false);
}
fn sunlitPlane(p: vec3f, n: vec3f, level: u32, graded: bool) -> f32 {
  let pU = dot(p, g.sunU);
  let pV = dot(p, g.sunV);
  let pS = dot(p, g.sun) + g.sunFar;
  let nU = dot(n, g.sunU);
  let nV = dot(n, g.sunV);
  let nS = dot(n, g.sun);
  let eU = dot(g.eye, g.sunU);
  let eV = dot(g.eye, g.sunV);
  for (var L = level; L < g.levels; L++) {
    let scale = g.level[L].scale;
    let proud = sunProud(n, scale / g.level[level].scale);
    let off = select(0.6, 0.0, proud > 0.0);
    let uv = vec2f(pU * scale + off * nU, pV * scale + off * nV);
    let eye = vec2f(eU * scale, eV * scale);
    if (any(abs(uv - eye) > vec2f(${SUN_AROUND * SUN_TILE - 2}.0))) { continue; }
    let sl = g.sunLevel[L];
    let wrap = vec2i(${SUN_SIDE - 1});
    let at = (vec2i(floor(uv + sl.base)) + ${SUN_SIDE}) & wrap;
    let tile = u32(at.x >> ${Math.log2(SUN_TILE)}u) + ${SUN_SIDE / SUN_TILE}u * u32(at.y >> ${Math.log2(SUN_TILE)}u);
    let word = select(sl.drawn0, sl.drawn1, (tile >> 5u) >= 4u)[(tile >> 5u) & 3u];
    if (((word >> (tile & 31u)) & 1u) == 0u) { continue; }
    let d = pS + select(0.6 * nS + 0.35, proud / max(nS, 0.05), proud > 0.0) / scale;
    // (A flat top follows its plane too: under a sun lower than 31 degrees a texel's step along it is more than the offset, and
    // roofs and squares shaded themselves in lines.)
    let slope = select(vec2f(0.0), vec2f(nU, nV) / (-max(nS, 0.05) * scale), proud > 0.0 || graded || n.y > 0.5);
    let between = uv + sl.base - 0.5;
    let low = vec2i(floor(between)) + ${SUN_SIDE};
    let f = fract(between);
    let d00 = d - dot(slope, f);
    let d10 = d00 + slope.x;
    let d01 = d00 + slope.y;
    let d11 = d10 + slope.y;
${marks ? `    let r00 = textureLoad(sunMap, low & wrap, L, 0).r;
    let r10 = textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r;
    let r01 = textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r;
    let r11 = textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r;
    if (((((bitcast<u32>(r00) & u32(d00 < r00)) | (bitcast<u32>(r10) & u32(d10 < r10)) | (bitcast<u32>(r01) & u32(d01 < r01)) | (bitcast<u32>(r11) & u32(d11 < r11)))) & 1u) != 0u) { return -2.0; }
    let s00 = step(r00, d00);
    let s10 = step(r10, d10);
    let s01 = step(r01, d01);
    let s11 = step(r11, d11);
` : `    let s00 = step(textureLoad(sunMap, low & wrap, L, 0).r, d00);
    let s10 = step(textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r, d10);
    let s01 = step(textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r, d01);
    let s11 = step(textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r, d11);
`}    return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  }
  return -1.0;
}
`

export const SUNLIT = sunlitText(false)

/** Glass (#163), for the world and for bodies: transmission tint and grazing reflection strength. */
export const GLASS = /* wgsl */ `
${glassClassWgsl(SHOP_WINDOWS)}${UPPER_WINDOW_SEED_WGSL}fn glassTint(kind: u32, thick: f32) -> vec3f {
  let ci = (kind >> 8u) & 255u;
  var base = looks.material[11].colour;
  if (ci != 0u && ci < ${UPPER_WINDOW_CI_MIN}u) { base = looks.palette[ci].rgb; }
  let hue = base / max(max(base.r, base.g), max(base.b, 0.001));
  return pow(mix(vec3f(1.0), hue, 0.25), vec3f(thick));
}
fn glassMirror(rd: vec3f, n: vec3f) -> f32 {
  let facing = 1.0 - clamp(dot(-rd, n), 0.0, 1.0);
  let f2 = facing * facing;
  return looks.material[11].mirror * (0.08 + 0.92 * f2 * f2 * facing);
}
// The same of a pane with a coat on it (#2580), which is there to throw the sun back: a sixth to a half of what falls on
// it square, by how pale the coat is, and in the coat's own colour the more it is met square.
fn coatMirror(rd: vec3f, n: vec3f, coat: vec3f) -> vec3f {
  let facing = 1.0 - clamp(dot(-rd, n), 0.0, 1.0);
  let f2 = facing * facing;
  let glance = f2 * f2 * facing;
  let pale = max(max(coat.r, coat.g), max(coat.b, 0.001));
  let square = mix(0.16, 0.55, smoothstep(0.02, 0.2, pale));
  return mix(square * mix(vec3f(1.0), coat / pale, 0.7), vec3f(1.0), glance);
}
// The short return faces of a stepped display pane are part of one sheet.
// Keep them transmissive in both the visibility and shading passes.
fn sashMirror(kind: u32, rd: vec3f, n: vec3f) -> f32 {
  let mirror = glassMirror(rd, n);
  return select(mirror, min(mirror, 0.12), displayPane(kind));
}
`

/**
 * Switches to compare the far handover against (#1657), both toggles so the WGSL text stays one of a fixed few:
 * `?farnoise=still` holds its threshold still at each pixel, as #1616 tried; `?farnoise=hard` closes the band to a line.
 */
const FAR_NOISE_STILL = new URLSearchParams(globalThis.location?.search ?? '').get('farnoise') === 'still'
const FAR_NOISE_HARD = new URLSearchParams(globalThis.location?.search ?? '').get('farnoise') === 'hard'

/** Half the voxel-to-far handover band in cells (50 m, capped at 10% of short reaches; shared by shader & CPU culling, #1657). */
export const FAR_HANDOVER_MAX_HALF_CELLS = 500
export const farHandoverHalfBand = (reachCells: number): number =>
  reachCells >= 500 ? Math.min(FAR_HANDOVER_MAX_HALF_CELLS, reachCells * 0.1) : 0

/** Where the far model takes over from the cells at a point p (far.ts), the same for both. */
export const HANDOVER = /* wgsl */ `
fn bayer4x4(px: vec2f) -> f32 {
  let p = vec2u(floor(px)) & vec2u(3u);
  let idx = (p.y << 2u) | p.x;
  const M = array<f32, 16>(
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0,
  );
  return (M[idx] + 0.5) * (1.0 / 16.0);
}
// Half the band's depth in cells for a reach (cells): 50 m (FAR_HANDOVER_MAX_HALF_CELLS), capped at a tenth of a short reach.
fn handoverBand(reach: f32) -> f32 {
  return ${FAR_NOISE_HARD ? '0.0' : 'select(0.0, min(500.0, reach * 0.1), reach >= 500.0)'};
}
// The frame's place in TAA's Halton cycle, from its jitter (\`jit\`, render pixels in [-0.5, 0.5]): the jitter's x is
// the cycle's index in base 2 read backwards (taa-config.ts haltonJitter), so its bits reversed give the index back.
fn handoverFrame(jit: vec2f) -> u32 {
  return reverseBits(u32((jit.x + 0.5) * 4294967296.0));
}
// The reach a pixel takes this frame (#1657). Over the band the share of pixels the far model takes rises from none to
// all, by interleaved gradient noise moved on each frame of TAA's cycle: each pixel takes the cells in some frames and
// the faces in others, in proportion to where it lies in the band, and TAA's history blends the two into a cross-fade.
// A threshold held still at a pixel (as #1616's 450-550 m band was) gave every pixel one side for good, and the band was
// a checker TAA could not hide; one turned by the jitter itself moved with TAA's own resampling and left stripes. The
// noise is read at the pixel's corner, so the march (march-trace core.ts, its pixel) and the faces (far.ts, the
// pixel's middle) take the same threshold from the same jitter: nothing is drawn twice or left out. With no jitter (TAA
// off, a still shot) there is nothing to blend over, and the band is a hard line.
fn ditherReach(reach: f32, px: vec2f, jit: vec2f) -> f32 {
  let turning = any(jit != vec2f(0.0));
  let band = select(0.0, handoverBand(reach), turning${FAR_NOISE_STILL ? ' || true' : ''});
  let at = floor(px) + 5.588238 * f32(handoverFrame(jit) & 63u);
  let threshold = ${FAR_NOISE_STILL ? 'bayer4x4(px)' : 'fract(52.9829189 * fract(dot(at, vec2f(0.06711056, 0.00583715))))'};
  return reach + (threshold - 0.5) * 2.0 * band;
}
fn inWedge(p: vec3f, wedge: vec4f, bear: vec4f) -> bool {
  let d = p.xz - wedge.xy;
  let b = atan2(d.x, -d.y);
  let bearing = select(b, b + 6.2831853, b < 0.0);
  return wedge.z > 0.0 && bearing > bear.x && bearing < bear.y && dot(d, d) < wedge.z * wedge.z;
}
fn kept(p: vec3f, k0: vec4f, k1: vec4f) -> bool {
  return k1.w > 0.0 && all(p >= k0.xyz) && all(p <= k1.xyz);
}
fn reachAt(p: vec3f, reach: f32, wedge: vec4f, bear: vec4f, k0: vec4f, k1: vec4f) -> f32 {
  return select(reach, min(reach, wedge.w), inWedge(p, wedge, bear) && !kept(p, k0, k1));
}
`

export const EDITED = (boxes: string) => /* wgsl */ `
fn edited(p: vec3f) -> bool {
  var hit = false;
  for (var i = 0u; i < ${EDITS}u; i++) {
    let lo = ${boxes}[2u * i];
    let hi = ${boxes}[2u * i + 1u];
    hit = hit || (hi.w > 0.0 && all(p >= lo.xyz) && all(p < hi.xyz));
  }
  return hit;
}
`

/** The sky's own colour along a look, and what the air between does to a thing seen far off. */
export const AIR = /* wgsl */ `
fn skyBaseRaw(rd: vec3f) -> vec3f {
  let up = clamp(rd.y, 0.0, 1.0);
  var horizon = g.skyHorizon.rgb;
  if (g.low > 0.0) {
    let sunward = max(dot(normalize(rd.xz + vec2f(0.0001, 0.0)), vec2f(g.skyHorizonSun.a, g.cloudTint.a)), 0.0);
    horizon = mix(horizon, g.skyHorizonSun.rgb, sunward * sunward);
  }
  var col = mix(horizon, g.skyZenith.rgb, pow(up, g.skyZenith.a));
  if (g.skyGain.z > 0.0) {
    let glow = vec3f(${CITY_GLOW.join(', ')}) * g.skyGain.z;
    col += glow * exp(-${CITY_GLOW_FALL.toFixed(1)} * up);
    horizon += glow;
  }
  let toward = max(dot(rd, g.sun), 0.0);
  let t3 = toward * toward * toward;
  col += g.lightSun.rgb * vec3f(1.0, 0.8, 0.56) * (t3 * t3 * 0.22 + t3 * g.skyHorizon.a);
  return mix(col, horizon * 0.94, clamp(-rd.y * 6.0, 0.0, 1.0));
}
fn skyBase(rd: vec3f) -> vec3f { return skyBaseRaw(rd) * g.skyGain.x; }
fn haze(rd: vec3f, dist: f32) -> f32 {
  let low = (g.eye.y - g.sea) / 12000.0;
  let rise = rd.y * dist / 12000.0;
  var thick = exp(-max(low, 0.0));
  if (abs(rise) > 0.01) { thick *= (1.0 - exp(-rise)) / rise; }
  return 1.0 - exp(-dist * 0.00003 * g.air.x * thick);
}
// A storm at dusk is lit from under by the town: steel blue above, and paler and bluer down where it meets the roofs, with the
// towers standing back in the same light. Only what the eye sees of the sky and the air: the street's fill is not this.
fn stormSky(up: f32) -> vec3f {
  return mix(vec3f(1.0), mix(vec3f(${STORM_SKY_HIGH.join(', ')}), vec3f(${STORM_SKY_LOW.join(', ')}), exp(-${STORM_SKY_FALL.toFixed(1)} * max(up, 0.0))), g.weather.x * clamp(1.0 - g.day / 0.35, 0.0, 1.0));
}
fn hazeColour(rd: vec3f) -> vec3f { return skyBaseRaw(vec3f(rd.x, max(rd.y, 0.02) * 0.3, rd.z)) * (1.6 * g.skyGain.w) * stormSky(rd.y); }
fn air(col: vec3f, rd: vec3f, dist: f32) -> vec3f { return mix(col, hazeColour(rd), haze(rd, dist)); }
`

/**
 * Energy-Conserving GGX Metallic/Roughness PBR lighting model (#165), shared by the world, bodies, people, and far model.
 * Keeps the exact 8-argument `shade(...)` signature (metallic = 0) and exposes `shadePbr(..., metallic)` for metallic materials.
 */
// (The night light's numbers and why they are what they are: style.ts NIGHT_LIFT, one copy for every pass that draws a room.)
export { NIGHT_LIFT, NIGHT_LIFT_FALLOFF } from '../style.ts'

export const NIGHT_NO_GI_SKY = 0.8

export const lightWgsl = (useF16: boolean) => /* wgsl */ `
var<private> nightAlbedo: f32 = 0.0;
// Optional dry-paint luminance reference for upright walls so rain splash & base patina darken honestly at dusk/night (#2648).
var<private> nightAlbedoRef: f32 = -1.0;
var<private> nightGlowW: vec2f = vec2f(0.0);
var<private> nightRed: f32 = 0.0;
// Limit the warm diffuse bounce on already saturated paint. The street glow
// was tuned on dark brick, which can take much more amber than bright lacquer.
var<private> nightPaint: f32 = 0.0;
var<private> nightLiftScale: f32 = 1.0;
// How strong the colour of the paint is, 0 for stone, plaster and road.
var<private> nightHue: f32 = 0.0;
fn nightT2() -> f32 { let t = clamp(1.0 - g.day / 0.35, 0.0, 1.0); return t * t; }
fn nightLift(open: f32, ny: f32) -> vec3f { let hue = nightHue * (1.0 - clamp(ny, 0.0, 1.0)); return mix(vec3f(${NIGHT_LIFT.map((v) => v.toFixed(3)).join(', ')}), vec3f(${NIGHT_LIFT_PAINT.map((v) => v.toFixed(3)).join(', ')}), hue) * (nightLiftScale * nightT2() * (1.0 - ${NIGHT_LIFT_RED_LESS.toFixed(2)} * nightRed * hue) * mix(${NIGHT_LIFT_WALL.toFixed(2)}, ${NIGHT_LIFT_UP.toFixed(2)}, clamp(ny, 0.0, 1.0)) * mix(${NIGHT_LIFT_SHELTERED.toFixed(2)}, 1.0, open) / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * mix(1.0, ${NIGHT_LIFT_PAINT_FALLOFF.toFixed(2)}, hue) * nightAlbedo * nightAlbedo)); }
fn nightGlow(ny: f32) -> vec3f { let rain = clamp(g.weather.x, 0.0, 1.0); return vec3f(${NIGHT_GLOW.map((v) => v.toFixed(3)).join(', ')}) * (nightT2() * (nightGlowW.x * (1.0 + ${NIGHT_RAIN_GLOW.toFixed(2)} * rain * nightRed) + nightGlowW.y * rain * nightRed) * (1.0 - nightPaint * smoothstep(0.0,0.8,rain)) * (1.0 - clamp(ny, 0.0, 1.0)) * (1.0 - smoothstep(${NIGHT_GLOW_PALE.map((v) => v.toFixed(2)).join(', ')}, nightAlbedo)) / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * nightAlbedo * nightAlbedo)); }
fn nightNoGiSky() -> f32 { return 1.0 - ${(1 - NIGHT_NO_GI_SKY).toFixed(2)} * nightT2(); }
// The share of the day's sky and bounce light a face keeps (#2591). At 1 a wall in shade stood within a third of a stop
// of the sunlit one across the street, so a noon street had no form; the sun is what draws it.
const DAY_FILL = 0.80;
// Ground open to the sky keeps more of it (#2569): a shaded street was an eleventh as bright as the sunlit one beside it,
// where a real one is a fifth, and the road and the cars' shade were lost in near black. Not a floor indoors (\`open\`).
const DAY_FILL_GROUND = 2.15;
// Plaster & Chrome (#2648): asymmetric 30% daytime wall desaturation removed now that walls keep truthful tones;
// pass-through helper stays defined for external LIGHT consumers (e.g. fittings-view.ts) so albedo is never greyed.
fn dayPaint(c: vec3f) -> vec3f { return c; }
fn dayFill(ny: f32, open: f32) -> f32 { return mix(1.0, mix(DAY_FILL, DAY_FILL_GROUND, smoothstep(0.35, 0.95, ny) * open), g.day); }
// Style C's paint is so vivid that its noon bounce turned a white house pink from across the street: half its hue stays.
fn dayBounce(c: vec3f) -> vec3f { return mix(c, vec3f(dot(c, vec3f(0.2126, 0.7152, 0.0722))), 0.5 * g.day); }
const ROOM_LIGHT = 1.6;
// The light of the night sky and the town's glow on a face (#255), the one rule for both precisions. The bodies, the
// people and the far model are shaded in f32 and the world in f16 where the GPU has it: when the f32 copy was 13 times
// the f16 one, with a lift of the paint's own colour for anything of low luminance, a red car shone flat red by night
// beside the street it stood on.
fn nightFill(ndv: f32) -> vec3f { return vec3f(0.062, 0.074, 0.100) * g.weather.z * (0.55 + 0.45 * ndv); }
var<private> roomLit: f32 = 1.0;
var<private> skyLit: f32 = 1.0;
// How near a thing hangs behind the pane it is seen through (1 at the glass), and how much of the sun falls on that pane.
var<private> hungAtGlass: f32 = 0.0;
var<private> paneSun: f32 = 1.0;
var<private> giOverride: vec4f = vec4f(0.0);
// 1 on what stands in the open past the voxel GI's reach (the last cells, the far model) while GI lights what is nearer.
var<private> pastGi: f32 = 0.0;
// The day's light on a face in the open as GI finds it: its own sky, and what sunlit ground and the sunlit walls across the
// way send back. The sky model alone has half of that on a roof and a third on a wall in shade, so a city seen from a hill
// went dark and blue at a line 390 m off (#2580). The two shares are fitted to what GI gives the walls of six places at
// 9:00, 14:00 and 16:30: 0.88, 0.90 and 0.62 in the middle; roofs have 0.64 at any of them.
const OPEN_GROUND = 1.33;
const OPEN_ACROSS = 0.24;
fn openAir(n: vec3f, sun: vec3f) -> vec3f {
  let above = 0.5 + 0.5 * n.y;
  let upright = 1.0 - abs(n.y);
  let sky = g.lightFill.rgb * (${GI_SKY_GAIN.base} + ${GI_SKY_GAIN.day} * g.day) * above;
  let across = max(length(sun.xz) - 0.6 * dot(n.xz, sun.xz), 0.0) * upright;
  let light = dayBounce(sky + g.lightSun.rgb * (OPEN_GROUND * max(sun.y, 0.0) * (1.0 - above) + OPEN_ACROSS * across));
  return mix(light, vec3f(dot(light, vec3f(0.2126, 0.7152, 0.0722))), 0.5 * upright);
}
// Directional L2 sky SH irradiance (linear, scaled to skylight luminance) set by march-shade when skyLut is active (#810).
var<private> skyShIrr: vec4f = vec4f(0.0);
// Where the voxel GI is on (giOverride.a > 0) it is the ambient: a room it finds sealed is dark but readable. Its floor
// is the brighter of nightFill and GI_FLOOR (linear irradiance), not a third of the outdoors' ambient with the room light
// in it, which lit every closed room like a shaded street (#407). Taking max (not sum) keeps night sealed rooms from
// inflating above nightFill. ROOM_LIGHT (the guess at light through windows the march cannot see) stays out of it: the GI
// sees the windows.
const GI_FLOOR = 0.042;
// How open to the sky GI finds a point: what it gathers over what the open sky would give there. 1.25 times the ratio, so
// that a face GI sees four fifths as bright as the sky model still mirrors the whole sky, and one half as bright is partly
// sheltered (0.63 open, #2648; at twice the ratio it kept the whole night lift). A sealed room (giOverride.rgb == 0) mirrors none of
// it at day or night. 1 where GI is off.
fn giOpenness(outdoor: vec3f, ndv: f32) -> f32 {
  if (giOverride.a <= 0.001) { return 1.0; }
  let lum = vec3f(0.2126, 0.7152, 0.0722);
  let open = clamp(1.25 * dot(giOverride.rgb, lum) / max(dot(outdoor, lum), 1e-3), 0.0, 1.0);
  return mix(1.0, open, giOverride.a);
}
// The light a face takes from all about it, besides the sun (f32): the sky over it, the bounce off the street, the room
// light a shaded face gets, the night's fill and the GI where it is on. \`outdoor\` is the open-air part GI's openness is
// measured against. One rule for every f32 surface (the pieces, the people, the far model, the street's mesh car #948);
// the f16 world below keeps its own precision copy of the same lines.
struct AmbientLight { outdoor: vec3f, irrad: vec3f }
fn ambientLight(n: vec3f, ndv: f32, sun: vec3f, direct: f32) -> AmbientLight {
  let above = 0.5 + 0.5 * n.y;
  let roomMask = 1.0 - smoothstep(0.0, 0.15, direct);
  let bounceW = (0.6 - 0.4 * n.y) * (0.5 + 0.5 * max(-dot(n, sun), 0.0)) * g.lightSun.a;
  let skylightBase = mix(vec3f(0.12, 0.118, 0.115) * g.lightFill.a, g.lightFill.rgb, above);
  let skylight = select(skylightBase, mix(skylightBase, skyShIrr.rgb, skyShIrr.a), skyShIrr.a > 0.001);
  let goldenBounce = mix(vec3f(0.24, 0.20, 0.15), g.lightSun.rgb * vec3f(0.34, 0.26, 0.17), g.low * g.day);
  let bounce = goldenBounce * bounceW;
  let room = g.lightSun.rgb * g.lightSun.a * g.weather.w * roomLit * ROOM_LIGHT * roomMask;
  let outAmb = (skylight + bounce) * skyLit;
  let nf = nightFill(ndv);
  var baseAmb = outAmb * nightNoGiSky() + room + nf;
  if (pastGi > 0.0) { baseAmb = mix(baseAmb, openAir(n, sun), pastGi * g.day); }
  let ambIrrad = select(baseAmb, mix(baseAmb, max(dayBounce(giOverride.rgb), max(nf, vec3f(GI_FLOOR))), giOverride.a), giOverride.a > 0.001);
  return AmbientLight(outAmb, ambIrrad * dayFill(n.y, giOpenness(outAmb, ndv)) + nightLift(giOpenness(outAmb, ndv), n.y) + nightGlow(n.y));
}
// How much of the surroundings a surface mirrors, by roughness and view angle: Karis's fit of the GGX split sum, as the
// scale (x) and bias (y) of f0. The bias goes to -0.0024 on the roughest faces, so a caller with f0 near 0 clamps.
fn envSplit(rough: f32, ndv: f32) -> vec2f {
  let r = rough * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
  let a = min(r.x * r.x, exp2(-9.28 * ndv)) * r.x + r.y;
  return vec2f(-1.04 * a + r.z, 1.04 * a + r.w);
}
fn shadePbrAo(albedo: vec3f, n: vec3f, rd: vec3f, sun: vec3f, direct: f32, directOpen: f32, ambientAo: vec3f, specAo: f32, rough: f32, glow: f32, metallic: f32) -> vec3f {
  let rawNightAlb = dot(max(albedo, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)); nightAlbedo = select(rawNightAlb, nightAlbedoRef, nightAlbedoRef >= 0.0); nightRed = smoothstep(0.35, 0.6, (albedo.r - max(albedo.g, albedo.b)) / max(albedo.r, 1e-4)); nightPaint = 0.88 * nightRed * smoothstep(0.18, 0.43, albedo.r); { let top = max(albedo.r, max(albedo.g, albedo.b)); nightHue = smoothstep(0.3, 0.7, (top - min(albedo.r, min(albedo.g, albedo.b))) / max(top, 1e-4)); } 
  let r = clamp(rough, 0.045, 1.0);
  let v = -rd;
  let ndv = max(dot(n, v), 0.001);
  // Rough dielectrics (earth, sand, grass, brick) scatter ambient via skylight/bounce rather than mirror IBL;
  // metallics and smooth dielectrics retain full GGX specular & hemisphere environment reflection.
  let specEnergy = mix(1.0 - 0.78 * r * r, 1.0, metallic);
  ${useF16 ? `let alb = vec3<f16>(min(max(albedo, vec3f(0.0)), vec3f(60000.0)));
  let met = f16(clamp(metallic, 0.0, 1.0));
  let f0 = mix(vec3<f16>(0.04h), alb, met);
  let sunCol = vec3<f16>(min(max(g.lightSun.rgb, vec3f(0.0)), vec3f(60000.0)));
  var directLit = vec3<f16>(0.0h);
  if (direct > 0.0) {
    let a = r * r;
    let a2 = a * a;
    let hRaw = sun + v;
    let hLen2 = dot(hRaw, hRaw);
    let hv = select(vec3f(0.0), hRaw * inverseSqrt(max(hLen2, 1e-10)), hLen2 > 1e-10);
    let ndh = max(dot(n, hv), 0.0);
    let vdh = max(dot(v, hv), 0.0);
    let ndl = max(dot(n, sun), 0.001);
    // Trowbridge-Reitz GGX NDF + Height-Correlated Smith-GGX Visibility (f32 for denominator precision).
    let dDen = ndh * ndh * (a2 - 1.0) + 1.0;
    let D = a2 / max(3.14159265 * dDen * dDen, 1e-5);
    let gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
    let gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
    let Vis = 0.5 / max(gv + gl, 1e-4);
    let dv = min(D * Vis, 16.0);
    let omVdh = 1.0 - vdh;
    let omVdh2 = omVdh * omVdh;
    let omVdh5 = omVdh2 * omVdh2 * omVdh;
    let F = f0 + (vec3<f16>(1.0h) - f0) * f16(omVdh5);
    let kD = (vec3<f16>(1.0h) - F * f16(specEnergy)) * (1.0h - met);
    let openH = f16(directOpen);
    directLit = sunCol * f16(direct * 3.6) * (kD * alb * (0.75h + 0.25h * openH) + F * f16(dv * 3.14159265 * specEnergy) * (0.65h + 0.35h * openH));
  }
  let fillCol = vec3<f16>(min(max(g.lightFill.rgb, vec3f(0.0)), vec3f(60000.0)));
  let above = 0.5 + 0.5 * n.y;
  let roomMask = 1.0 - smoothstep(0.0, 0.15, direct);
  let bounceW = (0.6 - 0.4 * n.y) * (0.5 + 0.5 * max(-dot(n, sun), 0.0)) * g.lightSun.a;
  let skylightBase = mix(vec3<f16>(0.12h, 0.118h, 0.115h) * f16(g.lightFill.a), fillCol, f16(above));
  let skylight = select(skylightBase, mix(skylightBase, vec3<f16>(min(max(skyShIrr.rgb, vec3f(0.0)), vec3f(60000.0))), f16(skyShIrr.a)), skyShIrr.a > 0.001);
  let goldenBounce = mix(vec3<f16>(0.24h, 0.20h, 0.15h), sunCol * vec3<f16>(0.34h, 0.26h, 0.17h), f16(g.low * g.day));
  let bounce = goldenBounce * f16(bounceW);
  let room = sunCol * f16(g.lightSun.a * g.weather.w * roomLit * ROOM_LIGHT * roomMask);
  let outAmb = (skylight + bounce) * f16(skyLit);
  let nf = nightFill(ndv);
  var baseAmb = outAmb * f16(nightNoGiSky()) + room + vec3<f16>(nf);
  if (pastGi > 0.0) { baseAmb = mix(baseAmb, vec3<f16>(openAir(n, sun)), f16(pastGi * g.day)); }
  let giRgbH = vec3<f16>(min(max(dayBounce(giOverride.rgb), vec3f(0.0)), vec3f(60000.0)));
  let giFloor = vec3<f16>(max(nf, vec3f(GI_FLOOR)));
  let giOpen = giOpenness(vec3f(outAmb), ndv);
  let ambIrrad = select(baseAmb, mix(baseAmb, max(giRgbH, giFloor), f16(giOverride.a)), giOverride.a > 0.001) * f16(dayFill(n.y, giOpen)) + vec3<f16>(nightLift(giOpen, n.y) + nightGlow(n.y));
  let omNdv = 1.0 - ndv;
  let omNdv2 = omNdv * omNdv;
  let omNdv5 = omNdv2 * omNdv2 * omNdv;
  let omR = 1.0 - r;
  let refl = reflect(rd, n);
  let envSky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
  let envUp = smoothstep(-0.65, 0.65, refl.y);
  // Matte faces mirror by the split sum, metals by their own weight. What a face mirrors it does not scatter.
  let split = envSplit(r, ndv);
  let matteEnv = max(f0 * f16(split.x) + vec3<f16>(f16(split.y)), vec3<f16>(0.0h));
  let metalEnv = (f0 + (max(vec3<f16>(f16(omR)), f0) - f0) * f16(omNdv5)) * f16(0.35 + 0.65 * omR);
  let fEnv = mix(matteEnv, metalEnv, met);
  let kDEnv = (vec3<f16>(1.0h) - fEnv) * (1.0h - met);
  let envGround = fillCol * 0.55h + vec3<f16>(0.14h, 0.145h, 0.155h) * f16(g.lightFill.a * 0.35 + g.lightSun.a * 0.95);
  let envSkyH = vec3<f16>(min(max(envSky, vec3f(0.0)), vec3f(60000.0)));
  let envSpec = mix(envGround, mix(fillCol, envSkyH, f16(1.0 - r * 0.75)), f16(envUp)) * fEnv * f16(skyLit * giOpen);
  let ambientLit = alb * kDEnv * ambIrrad * vec3<f16>(min(max(ambientAo, vec3f(0.0)), vec3f(60000.0))) + envSpec * f16(specAo);
  return vec3f(directLit + ambientLit + alb * f16(glow * 3.2));` : `let f0 = mix(vec3f(0.04), albedo, metallic);
  var directLit = vec3f(0.0);
  if (direct > 0.0) {
    let a = r * r;
    let a2 = a * a;
    let hRaw = sun + v;
    let hLen2 = dot(hRaw, hRaw);
    let hv = select(vec3f(0.0), hRaw * inverseSqrt(max(hLen2, 1e-10)), hLen2 > 1e-10);
    let ndh = max(dot(n, hv), 0.0);
    let vdh = max(dot(v, hv), 0.0);
    let ndl = max(dot(n, sun), 0.001);
    let dDen = ndh * ndh * (a2 - 1.0) + 1.0;
    let D = a2 / max(3.14159265 * dDen * dDen, 1e-5);
    let gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
    let gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
    let Vis = 0.5 / max(gv + gl, 1e-4);
    let dv = min(D * Vis, 16.0);
    let omVdh = 1.0 - vdh;
    let omVdh2 = omVdh * omVdh;
    let omVdh5 = omVdh2 * omVdh2 * omVdh;
    let F = f0 + (vec3f(1.0) - f0) * omVdh5;
    let kD = (vec3f(1.0) - F * specEnergy) * (1.0 - metallic);
    let SUN_LIGHT = g.lightSun.rgb;
    directLit = SUN_LIGHT * direct * 3.6 * (kD * albedo * (0.75 + 0.25 * directOpen) + F * (dv * 3.14159265 * specEnergy) * (0.65 + 0.35 * directOpen));
  }
  let amb = ambientLight(n, ndv, sun, direct);
  let ambIrrad = amb.irrad;
  let giOpen = giOpenness(amb.outdoor, ndv);
  let omNdv = 1.0 - ndv;
  let omNdv2 = omNdv * omNdv;
  let omNdv5 = omNdv2 * omNdv2 * omNdv;
  let omR = 1.0 - r;
  let refl = reflect(rd, n);
  let envSky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
  let envUp = smoothstep(-0.65, 0.65, refl.y);
  let split = envSplit(r, ndv);
  let matteEnv = max(f0 * split.x + vec3f(split.y), vec3f(0.0));
  let metalEnv = (f0 + (max(vec3f(omR), f0) - f0) * omNdv5) * (0.35 + 0.65 * omR);
  let fEnv = mix(matteEnv, metalEnv, metallic);
  let kDEnv = (vec3f(1.0) - fEnv) * (1.0 - metallic);
  let envGround = g.lightFill.rgb * 0.55 + vec3f(0.14, 0.145, 0.155) * (g.lightFill.a * 0.35 + g.lightSun.a * 0.95);
  let envSpec = mix(envGround, mix(g.lightFill.rgb, envSky, 1.0 - r * 0.75), envUp) * fEnv * (skyLit * giOpen);
  let ambientLit = albedo * kDEnv * ambIrrad * ambientAo + envSpec * specAo;
  return directLit + ambientLit + albedo * glow * 3.2;`}
}
fn shadePbr(albedo: vec3f, n: vec3f, rd: vec3f, sun: vec3f, direct: f32, open: f32, rough: f32, glow: f32, metallic: f32) -> vec3f {
  return shadePbrAo(albedo, n, rd, sun, direct, open, vec3f(open), open, rough, glow, metallic);
}
fn shade(albedo: vec3f, n: vec3f, rd: vec3f, sun: vec3f, direct: f32, open: f32, rough: f32, glow: f32) -> vec3f {
  return shadePbr(albedo, n, rd, sun, direct, open, rough, glow, 0.0);
}
`

export const LIGHT = lightWgsl(false)
