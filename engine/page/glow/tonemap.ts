// Tone mapping and display: the SDR curve (the calibrated filmic default, AgX or ACES), grade, vignette, rain and the composite shader text (#163, #1603).
import { NEAR, BLOOM_DAY_MATTE_OVER, BLOOM_NIGHT_OVER, BLOOM_MATTE_KNEE } from '../../probe/gpu.ts'

export const query = typeof location === 'undefined' ? null : new URLSearchParams(location.search)

export const tonemap = query?.get('tonemap')

export const TONEMAP_ACES = tonemap === 'aces'

export const GT7 = tonemap !== 'agx' && !TONEMAP_ACES

/** What every pass of this file starts with: the picture, the uniforms, the triangle that covers the view. */
export const HEAD = /* wgsl */ `@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var smooth_: sampler;
@group(0) @binding(2) var spread: texture_2d<f32>;
struct U {
  step: vec2f,      // texel step (in bright/blur/down), or grade (sat, contrast) in last
  strength: f32,    // night factor in bright, bloom gain in plain/last
  pad: f32,         // drive energy (0..1) in last
  tint: vec4f,      // rgb realm tint, a = drift (-1..1) in last
  uvMax: vec2f,     // active sub-rect UV extent of picture
  uvClamp: vec2f,   // max safe sample UV inside picture's active sub-rect
  spreadMax: vec2f, // active sub-rect UV extent of spread (last)
  extra: vec2f,     // x = rcasEffSharp, y = exposure (byte offset 60, copied by meter)
  rain: vec4f,      // x = aspect (srcW/srcH), y = time, z = rainStrength, w = under cover
  srcStep: vec4f,   // xy = active depth size when scoped, zw = 1/allocW, 1/allocH (for RCAS cardinal taps)
  veil: vec4f,      // xy = blur radius in picture uv, z = light kept, w = 1 behind an open wheel (last)
}
@group(0) @binding(3) var<uniform> u: U;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> Out {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: Out;
  out.pos = vec4f(p * 2.0 - 1.0, 0.5, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

`

/** From linear light to what a screen shows. */
export const TONE = /* wgsl */ `// Troy Sobotka's AgX (fast 6th-order polynomial sigmoid with inset/outset matrices and subtle punchy look).
// Output is already sRGB display-encoded [0..1] (ready for bgra8unorm swapchain).
const AGX_INSET = mat3x3f(
  vec3f(0.842479062253094,  0.0423282422610123, 0.0423756549057051),
  vec3f(0.0784335999999992, 0.878468636469772,  0.0784336),
  vec3f(0.0792237451477643, 0.0791661274605434, 0.879142973793104)
);
const AGX_OUTSET = mat3x3f(
  vec3f( 1.19687900512017,   -0.0528968517574562, -0.0529716355144438),
  vec3f(-0.0980208811401368,  1.15190312990417,   -0.0980434501171241),
  vec3f(-0.0990297440797205, -0.0989611768448433,  1.15107367264116)
);
fn agxDefaultContrastApprox(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
}
fn agxLook(val: vec3f) -> vec3f {
  // Neutral-saturation AgX CDL look (slope 1.015, power 1.56, sat 1.00): deepens the dark shadow toe and asphalt
  // while leaving hour-dependent grade as the single saturation control (no double-saturation).
  return pow(max(val * 1.015, vec3f(0.0)), vec3f(1.56));
}
fn tonemapAgX(color: vec3f) -> vec3f {
  let minEv = -12.47393;
  let maxEv = 4.026069;
  var val = AGX_INSET * max(color, vec3f(0.0));
  val = clamp(log2(max(val, vec3f(1e-10))), vec3f(minEv), vec3f(maxEv));
  val = (val - minEv) / (maxEv - minEv);
  val = agxDefaultContrastApprox(val);
  val = agxLook(val);
  val = AGX_OUTSET * val;
  return clamp(val, vec3f(0.0), vec3f(1.0));
}
fn tonemapAces(color: vec3f) -> vec3f {
  let x = max(color, vec3f(0.0));
  let y = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  return pow(y, vec3f(0.4545));
}

`

// SDR variant of Polyphony Digital's SIGGRAPH 2025 Color Volume Mapping (license in NOTICE).
// Linear sRGB -> cube-root LMS, where Oklab is a linear transform. The neutral axis is (L,L,L):
// scaling both opponent channels equally therefore needs neither the a/b rows nor their inverse.
export const GT7_WGSL = /* wgsl */ `
fn rootLms(rgb: vec3f) -> vec3f {
  let lms = mat3x3f(vec3f(.41222147,.21190350,.08830246),
                    vec3f(.53633254,.68069955,.28171884),
                    vec3f(.05144599,.10739696,.62997870)) * rgb;
  return pow(lms, vec3f(1.0/3.0));
}
fn tonemapGt7(rgb: vec3f) -> vec3f {
  let x = max(rgb, vec3f(0));
  const mid = 0.538;
  const linearEnd = 0.444;
  const k = (1.0-linearEnd) / (1.0-0.25);
  let toeX = min(x, vec3f(mid));
  let toe = mix(mid * pow(toeX / mid, vec3f(1.20)), toeX, smoothstep(vec3f(0), vec3f(mid), toeX));
  let shoulder = linearEnd + k * (1.0 - exp((linearEnd - x) / k));
  let skew = select(toe, shoulder, x >= vec3f(linearEnd));
  let src = rootLms(x);
  const lightness = vec3f(.21045426,.79361779,-.00407205);
  let L = dot(src, lightness);
  let mappedL = dot(rootLms(skew), lightness);
  let roots = mappedL + (src - L) * (1.0 - smoothstep(.98, 1.16, L));
  let scaled = mat3x3f(vec3f(4.07674166,-1.268438,.00419609),
                       vec3f(-3.30771159,2.6097574,-.70341861),
                       vec3f(.23096993,-.34131940,1.69906252)) * (roots * roots * roots);
  let y = clamp(mix(skew, scaled, .6), vec3f(0), vec3f(1));
  return select(12.92*y, 1.055*pow(y,vec3f(1.0/2.4))-.055, y > vec3f(.0031308));
}
`

/**
 * The picture's display transform alone, defining `fn displayColor(x: vec3f) -> vec3f` (#1360): the hardware UI pass
 * (hw-ui/) maps the light it refracts through glass with it, so the world seen through a panel is the world around it.
 */
export const DISPLAY_TRANSFORM_WGSL = TONE + (GT7 ? GT7_WGSL : '') + `
fn displayColor(x: vec3f) -> vec3f { return ${GT7 ? 'tonemapGt7' : TONEMAP_ACES ? 'tonemapAces' : 'tonemapAgX'}(x); }
`

export const DISPLAY = TONE + (GT7 ? GT7_WGSL : '') + `
override RCAS: bool = false;
override RAIN: bool = false;
override SCOPE: bool = false;
@group(0) @binding(4) var scopeDepth: texture_depth_2d;

// Bend the resolved picture, including its bloom. The HUD etching stays in screen
// space. Radii match the eyepiece in vmin, even on a portrait or ultrawide display.
fn lensRadius(delta: vec2f) -> f32 {
  return length(delta * vec2f(u.rain.x, 1.0)) / min(u.rain.x, 1.0);
}
fn lensUv(uv: vec2f) -> vec2f {
  if (!SCOPE) { return uv; }
  let d = uv - 0.5;
  let edge = smoothstep(0.19, 0.64, lensRadius(d));
  return uv - d * (0.052 * edge * edge);
}

fn lensEdge(uv: vec2f) -> f32 {
  return smoothstep(0.24, 0.58, lensRadius(uv - 0.5));
}
fn lensFalloff(edge: f32) -> f32 {
  return 1.0 - 0.32 * edge * edge;
}

// RGB and the amount of softness, so dispersion can taper on defocused edges.
fn lensFocus(uv: vec2f, sharp: vec3f) -> vec4f {
  if (!SCOPE) { return vec4f(sharp, 0.0); }
  let radius = lensRadius(uv - 0.5);
  let lo = u.srcStep.zw * 0.5;
  let hi = u.uvClamp;
  let q = uv * u.uvMax;
  var col = sharp;
  // Undo the perspective depth scale (10 cells per metre). The offset
  // cancels on subtraction. A larger difference in reciprocal metres gives a
  // wider blur, with a sharp band around the focus plane and the optical axis.
  const inverseMetres = 10.0 / ${NEAR.toFixed(8)};
  let dims = vec2i(u.srcStep.xy);
  let z = textureLoad(scopeDepth, clamp(vec2i(uv * u.srcStep.xy), vec2i(0), dims - 1), 0);
  let focus = textureLoad(scopeDepth, dims / 2, 0);
  let blur = smoothstep(0.001, 0.015, abs(z - focus) * inverseMetres) * smoothstep(0.025, 0.12, radius);
  if (blur > 0.01) {
    // Scale with the active picture, down to a one-texel sampling floor.
    let size = u.uvMax / u.srcStep.zw;
    let step = u.srcStep.zw * max(1.0, min(size.x, size.y) / 720.0) * blur;
    let dx = step * vec2f(1.2, 0.55);
    let dy = step * vec2f(-0.55, 1.2);
    let soft = textureSampleLevel(picture, smooth_, clamp(q + dx, lo, hi), 0.0).rgb
             + textureSampleLevel(picture, smooth_, clamp(q - dx, lo, hi), 0.0).rgb
             + textureSampleLevel(picture, smooth_, clamp(q + dy, lo, hi), 0.0).rgb
             + textureSampleLevel(picture, smooth_, clamp(q - dy, lo, hi), 0.0).rgb;
    col = mix(col, soft * 0.25, blur * 0.8);
  }
  return vec4f(col, blur);
}

fn lensColor(uv: vec2f, sharp: vec3f) -> vec3f {
  if (!SCOPE) { return sharp; }
  let focused = lensFocus(uv, sharp);
  var col = focused.rgb;
  // Dispersion increases smoothly toward the rim. Keep the center channel
  // aligned with the geometric image, and fade all channels into the housing.
  let edge = lensEdge(uv);
  if (edge > 0.001) {
    let offset = (uv - 0.5) * u.uvMax * (0.004 * edge);
    let q = uv * u.uvMax;
    let lo = u.srcStep.zw * 0.5;
    let hi = u.uvClamp;
    let red = textureSampleLevel(picture, smooth_, clamp(q + offset, lo, hi), 0.0).r;
    let blue = textureSampleLevel(picture, smooth_, clamp(q - offset, lo, hi), 0.0).b;
    col = mix(col, vec3f(red, col.g, blue), edge * (1.0 - 0.65 * focused.a));
  }
  return max(col, vec3f(0.0)) * lensFalloff(edge);
}


fn displayColor(x: vec3f) -> vec3f { return ${GT7 ? 'tonemapGt7' : TONEMAP_ACES ? 'tonemapAces' : 'tonemapAgX'}(x); }
// Triangular interleaved gradient noise dither (±0.5/255) before 8-bit swapchain quantization.
fn dither8Bit(p: vec2f) -> f32 {
  let n = fract(52.9829189 * fract(dot(floor(p), vec2f(0.06711056, 0.00583715))));
  let tri = n * 2.0 - 1.0;
  let r = sign(tri) * (1.0 - sqrt(max(1.0 - abs(tri), 0.0)));
  return r * (0.5 / 255.0);
}
fn rcasKarisFwd(c: vec3f) -> vec3f {
  let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  return c / (1.0 + y);
}
fn rcasKarisInv(c: vec3f) -> vec3f {
  let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  return c / max(1.0 - y, 1e-4);
}
fn rcasPercFwd(c: vec3f) -> vec3f {
  return sqrt(max(rcasKarisFwd(c), vec3f(0.0)));
}
fn rcasPercInv(p: vec3f) -> vec3f {
  let q = max(p, vec3f(0.0));
  return rcasKarisInv(q * q);
}
fn rcasYcocgLuma(c: vec3f) -> f32 {
  return 0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
}
// Behind an open weapon wheel (#2414) the picture is softened and dimmed here, where the wheel's CSS backdrop blur did it
// over the finished frame: nine taps in place of the sharpening's five, no pass and no target of its own.
fn sampleVeiled(c: vec3f, picUv: vec2f, srcLo: vec2f, srcHi: vec2f) -> vec3f {
  let r = u.veil.xy;
  let k = r * 0.5;
  var sum = c * 4.0;
  sum += 2.0 * textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(k.x, k.y), srcLo, srcHi), 0.0).rgb;
  sum += 2.0 * textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(-k.x, k.y), srcLo, srcHi), 0.0).rgb;
  sum += 2.0 * textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(k.x, -k.y), srcLo, srcHi), 0.0).rgb;
  sum += 2.0 * textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(-k.x, -k.y), srcLo, srcHi), 0.0).rgb;
  sum += textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(r.x, 0.0), srcLo, srcHi), 0.0).rgb;
  sum += textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(-r.x, 0.0), srcLo, srcHi), 0.0).rgb;
  sum += textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(0.0, r.y), srcLo, srcHi), 0.0).rgb;
  sum += textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(0.0, -r.y), srcLo, srcHi), 0.0).rgb;
  return max(sum, vec3f(0.0)) * (u.veil.z / 16.0);
}
// Single-tap scene fetch when RCAS == false, or 5-tap perceptual-space AMD FidelityFX RCAS when RCAS == true (#1182).
fn sampleScene(picUv: vec2f, srcLo: vec2f, srcHi: vec2f) -> vec3f {
  let cLin = max(textureSampleLevel(picture, smooth_, picUv, 0.0).rgb, vec3f(0.0));
  if (u.veil.w > 0.5) { return sampleVeiled(cLin, picUv, srcLo, srcHi); }
  if (!RCAS) { return cLin; }
  let effSharp = clamp(u.extra.x, 0.0, 1.0);
  if (effSharp <= 1e-4) { return cLin; }
  let stepUv = u.srcStep.zw;
  let nLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(0.0, -stepUv.y), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let sLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(0.0,  stepUv.y), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let wLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(-stepUv.x, 0.0), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let eLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f( stepUv.x, 0.0), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let c = rcasPercFwd(cLin);
  let n = rcasPercFwd(nLin);
  let s = rcasPercFwd(sLin);
  let w = rcasPercFwd(wLin);
  let e = rcasPercFwd(eLin);
  let min5 = min(c, min(min(n, s), min(w, e)));
  let max5 = max(c, max(max(n, s), max(w, e)));
  let limLo = min5 / max(4.0 * max5, vec3f(1e-4));
  let limHi = (vec3f(1.0) - max5) / max(4.0 * (vec3f(1.0) - min5), vec3f(1e-4));
  let minLo = min(limLo.r, min(limLo.g, limLo.b));
  let minHi = min(limHi.r, min(limHi.g, limHi.b));
  let peak = -min(minLo, minHi);
  let lC = rcasYcocgLuma(c);
  let lN = rcasYcocgLuma(n);
  let lS = rcasYcocgLuma(s);
  let lW = rcasYcocgLuma(w);
  let lE = rcasYcocgLuma(e);
  let lMin = min(lC, min(min(lN, lS), min(lW, lE)));
  let lMax = max(lC, max(max(lN, lS), max(lW, lE)));
  let nz = 0.25 * (lN + lS + lW + lE) - lC;
  let noiseRatio = clamp(abs(nz) / max(lMax - lMin, 1e-4), 0.0, 1.0);
  let noiseDamp = 1.0 - 0.35 * smoothstep(0.65, 1.0, noiseRatio);
  let lobe = max(peak, -0.1875) * effSharp * noiseDamp;
  let sharpened = ((n + s + w + e) * lobe + c) / (1.0 + 4.0 * lobe);
  return rcasPercInv(clamp(sharpened, min5, max5));
}
// Sample within the active bloom rectangle even when the backing texture is larger after a resize.
fn bloomUv(uv: vec2f) -> vec2f {
  let inset = vec2f(0.5) / vec2f(textureDimensions(spread));
  return clamp(uv * u.spreadMax, inset, max(inset, u.spreadMax - inset));
}
fn rainChance(c: vec2i) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 83492791u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
// One depth of falling rain, 0 to 1 (#3038). Lengths are in heights of the view, so a wide window shows more rain, not
// wider rain. Every drop draws its own place, length and brightness when it is born: no column of the view is a rail.
//   grid: columns and rows a height; fall: heights a second; size: half a streak's width, and its length;
//   lean: how far it slants; share: how many cells hold a drop.
fn rainLayer(p: vec2f, seed: i32, grid: vec2f, fall: f32, size: vec2f, lean: f32, share: f32) -> f32 {
  let x = (p.x + p.y * lean) * grid.x + f32(seed) * 0.37;
  let column = i32(floor(x));
  let own = rainChance(vec2i(column, seed));
  // Whole rows fallen are counted apart, so hours of rain do not coarsen the streaks.
  let fallen = u.rain.y * fall * (0.88 + 0.24 * own) * grid.y;
  let y = p.y * grid.y + own * 31.0 - fract(fallen);
  let drop = rainChance(vec2i(column * 8 + seed, i32(floor(y)) - i32(floor(fallen))));
  let a = min(drop / max(share, 0.01), 1.0);
  let b = fract(a * 61.0);
  let c = fract(a * 977.0);
  // A streak finer than a pixel is drawn a pixel wide and fainter, so it does not sparkle.
  let wide = size.x * (0.7 + 0.6 * b);
  // xy sizes the depth buffer under cover or through a scope. The resolved picture can be larger.
  let height = max(1.0, u.uvMax.y / u.srcStep.w);
  let reach = max(wide, 1.0 / height) * grid.x;
  let edge = min(reach, 0.5);
  let across = (fract(x) - mix(edge, 1.0 - edge, c)) / max(reach, 0.0001);
  let tall = min(size.y * grid.y * (0.55 + 0.9 * a), 1.0);
  let along = (fract(y) - (1.0 - tall) * b) / tall;
  let feather = max(1.0 - across * across, 0.0);
  // Faint where it came from, brightest just behind the drop.
  let body = smoothstep(0.0, 0.75, along) * (1.0 - smoothstep(0.82, 1.0, along));
  return select(0.0, feather * feather * body * (0.35 + 0.65 * c) * min(1.0, wide * height), drop < share);
}
// Falling rain folded into the final composite behind override RAIN (#1182): four depths, from a few long soft streaks
// near the eye to a fine haze of short ones far off. It is added after the tone map, so it brings its own light.
// Use the same exposed scene and bloom as the lens sees, without reading either texture again.
fn rainStreak(inUv: vec2f, seen: vec3f, glow: vec3f) -> vec3f {
  if (!RAIN) { return vec3f(0.0); }
  var strength = u.rain.z;
  if (u.rain.w > 0.0) {
    // Under a roof, hide the near streaks but leave lighter rain in the distance.
    // Reversed depth is 1 / distance in cells. Fade in over 14–25 metres.
    let at = min(vec2i(lensUv(inUv) * u.srcStep.xy), vec2i(u.srcStep.xy) - 1);
    let z = textureLoad(scopeDepth, at, 0);
    // On the underside of a deck the surface recedes down the image.
    let below = textureLoad(scopeDepth, min(at + vec2i(0, 2), vec2i(u.srcStep.xy) - 1), 0);
    strength *= select(0.0, 0.45 * (1.0 - smoothstep(1.0 / 250.0, 1.0 / 140.0, z)), below >= z - 0.000002);
  }
  let p = inUv * vec2f(u.rain.x, 1.0);
  // Gusts: the finer rain thickens and thins in broad sheets that drift across.
  let gust = 0.72 + 0.28 * sin(p.x * 3.1 + p.y * 1.7 - u.rain.y * 0.9 + 1.6 * sin(p.x * 1.3 + u.rain.y * 0.37));
  let fall = 0.62 * rainLayer(p, 1, vec2f(11.0, 1.3), 3.3, vec2f(0.0034, 0.32), 0.085, 0.5)
           + 1.1 * rainLayer(p, 2, vec2f(40.0, 2.6), 2.7, vec2f(0.0015, 0.17), 0.075, 0.62)
           + (1.25 * rainLayer(p, 3, vec2f(100.0, 5.0), 2.0, vec2f(0.00105, 0.10), 0.065, 0.68)
           + 1.1 * rainLayer(p, 4, vec2f(200.0, 9.0), 1.4, vec2f(0.0008, 0.06), 0.06, 0.75)) * gust;
  // A drop gathers light from all round: the grey sky, and the glow of any lamp it falls through (the bloom).
  // Before something as bright as itself it hardly shows.
  let sky = vec3f(0.80, 0.88, 1.0) / (1.0 + 2.2 * luma(max(seen, vec3f(0.0))));
  let lamp = min(max(glow, vec3f(0.0)) * 3.0, vec3f(1.6));
  return (sky + lamp) * fall * strength;
}
`

export const LAST_RGB = /* wgsl */ `
fn lastRgb(in: Out, coverage: f32) -> vec3f {
  let d = in.uv - 0.5;
  let srcLo = max(vec2f(0.0005), u.srcStep.zw * 0.5);
  let srcHi = max(srcLo, u.uvClamp);
  let uv = lensUv(in.uv);
  let baseUv = clamp(uv * u.uvMax, srcLo, srcHi);
  let c = lensColor(uv, sampleScene(baseUv, srcLo, srcHi));

  // Expose scene into working HDR space, add linear HDR bloom, then gentle vignette before tonemapping.
  // Per-object & camera motion blur belongs exclusively to the depth-aware velocity-tile pass in looks.ts.
  let energy = u.pad;
  var exposed = c * u.extra.y;
  let bloom = max(textureSampleLevel(spread, smooth_, bloomUv(uv), 0.0).rgb, vec3f(0.0));
  let streak = rainStreak(in.uv, exposed, bloom * u.strength);
  exposed += bloom * u.strength;
  // Gentle lens vignette in linear space (tightens subtly at high speed without crushing night corners).
  exposed *= max(0.0, 1.0 - dot(d, d) * (0.26 + energy * 0.10));

  // Tonemap linear HDR -> sRGB display space.
  var outCol = displayColor(exposed);

  // Hour-dependent subtle colour/contrast grade, realm tint, and 8-bit triangular dither.
  outCol = mix(vec3f(dot(outCol, vec3f(0.3, 0.59, 0.11))), outCol, u.step.x);
  outCol = mix(outCol, outCol * outCol * (3.0 - 2.0 * outCol), u.step.y);
  let rgb = clamp(outCol * u.tint.rgb + vec3f(dither8Bit(in.pos.xy)), vec3f(0.0), vec3f(1.0));
  return min(vec3f(1.0), rgb * coverage + streak);
}
`

export const PORTAL_CODE = /* wgsl */ `${HEAD}${DISPLAY}${LAST_RGB}
@group(1) @binding(0) var maskTex: texture_2d<f32>;
@group(1) @binding(1) var<uniform> maskU: vec4f;
@fragment fn lastPortal(in: Out) -> @location(0) vec4f {
  let mLo = vec2f(0.0005);
  let mUv = clamp(lensUv(in.uv) * maskU.xy, mLo, max(mLo, maskU.zw));
  let a = clamp(textureSampleLevel(maskTex, smooth_, mUv, 0.0).r, 0.0, 1.0);
  return vec4f(lastRgb(in, a), a);
}
// Multiplicative portal cutout pass (loadOp: 'load') so active Look Themes or FX passes never drop skyscraper portals (#1491).
@fragment fn applyPortalMask(in: Out) -> @location(0) vec4f {
  let mLo = vec2f(0.0005);
  let mUv = clamp(lensUv(in.uv) * maskU.xy, mLo, max(mLo, maskU.zw));
  let a = clamp(textureSampleLevel(maskTex, smooth_, mUv, 0.0).r, 0.0, 1.0);
  return vec4f(0.0, 0.0, 0.0, a);
}
`

export const codeOf = (useF16: boolean) => /* wgsl */ `${useF16 ? 'enable f16;\n' : ''}
${HEAD}// Soft-knee bloom extraction in exposed linear HDR space.
fn softBloom(c: vec3f, threshold: f32, knee: f32) -> vec3f {
  let br = max(c.r, max(c.g, c.b));
  let soft = clamp(br - threshold + knee, 0.0, 2.0 * knee);
  let rq = (soft * soft) / max(4.0 * knee, 1e-5);
  let contrib = max(rq, br - threshold) / max(br, 1e-5);
  return c * contrib;
}

// Karis-averaged 4-tap downsample from Linear HDR scene: extracts luminance > threshold with 1 / (1 + luma)
// weighting to suppress sub-pixel specular/lamp firefly flicker.
@fragment fn bright(in: Out) -> @location(0) vec4f {
  let base = in.uv * u.uvMax;
  let lo = u.step * 0.5;
  let hi = max(lo, u.uvClamp);
  let exposure = u.extra.y;
  let nightMask = min(u.strength * 1.45, 1.0);
  // This pass cannot tell a sunlit wall from a lamp, so by day it keeps the matte threshold (#810, probe/gpu.ts).
  let threshold = mix(${BLOOM_DAY_MATTE_OVER.toFixed(3)}, ${BLOOM_NIGHT_OVER.toFixed(3)}, nightMask);
  let knee = ${BLOOM_MATTE_KNEE.toFixed(3)};
  var sum = vec3f(0.0);
  var wSum = 0.0;
  for (var k = 0; k < 4; k++) {
    let suv = clamp(base + (vec2f(f32(k & 1), f32(k >> 1)) - 0.5) * u.step * 2.0, lo, hi);
    let raw = max(textureSampleLevel(picture, smooth_, suv, 0.0).rgb, vec3f(0.0));
    let exposed = min(raw * exposure, vec3f(20.0));
    let rawBloom = softBloom(exposed, threshold, knee);
    let b = rawBloom / (1.0 + luma(rawBloom) * 0.05);
    let w = 1.0 / (1.0 + luma(b) * 0.08);
    sum += b * w;
    wSum += w;
  }
  return vec4f(sum / max(wSum, 1e-5), 1.0);
}

// Quarter-size downsample of the bloom pyramid (clamped inside active sub-rect).
@fragment fn down(in: Out) -> @location(0) vec4f {
  let base = in.uv * u.uvMax;
  let lo = u.step * 0.5;
  let hi = max(lo, u.uvClamp);
  ${useF16 ? 'var sum = vec3<f16>(0.0h);' : 'var sum = vec3f(0.0);'}
  for (var k = 0; k < 4; k++) {
    let suv = clamp(base + (vec2f(f32(k & 1), f32(k >> 1)) - 0.5) * u.step * 2.0, lo, hi);
    let c = min(max(textureSampleLevel(picture, smooth_, suv, 0.0).rgb, vec3f(0.0)), vec3f(60000.0));
    ${useF16 ? 'sum += vec3<f16>(c);' : 'sum += c;'}
  }
  return vec4f(vec3f(sum) * 0.25, 1.0);
}

// Upsample/add wide bloom onto near bloom.
@fragment fn plain(in: Out) -> @location(0) vec4f {
  let suv = clamp(in.uv * u.uvMax, vec2f(0.0), u.uvClamp);
  return vec4f(textureSampleLevel(picture, smooth_, suv, 0.0).rgb * u.strength, 1.0);
}

// Separable 9-tap Gaussian blur (5 bilinear taps), clamped inside the active sub-rect so unused texels never bleed.
@fragment fn blur(in: Out) -> @location(0) vec4f {
  let base = in.uv * u.uvMax;
  let lo = abs(u.step) * 0.5;
  let hi = max(lo, u.uvClamp);
  ${useF16
    ? `var sum = vec3<f16>(min(max(textureSampleLevel(picture, smooth_, clamp(base, lo, hi), 0.0).rgb, vec3f(0.0)), vec3f(60000.0))) * 0.227h;
  for (var k = 1; k < 3; k++) {
    let off = u.step * select(3.2308, 1.3846, k == 1);
    let w = select(0.07h, 0.316h, k == 1);
    let a = vec3<f16>(min(max(textureSampleLevel(picture, smooth_, clamp(base + off, lo, hi), 0.0).rgb, vec3f(0.0)), vec3f(60000.0)));
    let b = vec3<f16>(min(max(textureSampleLevel(picture, smooth_, clamp(base - off, lo, hi), 0.0).rgb, vec3f(0.0)), vec3f(60000.0)));
    sum += (a + b) * w;
  }
  return vec4f(vec3f(sum), 1.0);`
    : `var sum = textureSampleLevel(picture, smooth_, clamp(base, lo, hi), 0.0).rgb * 0.227;
  for (var k = 1; k < 3; k++) {
    let off = u.step * select(3.2308, 1.3846, k == 1);
    let w = select(0.07, 0.316, k == 1);
    sum += (textureSampleLevel(picture, smooth_, clamp(base + off, lo, hi), 0.0).rgb + textureSampleLevel(picture, smooth_, clamp(base - off, lo, hi), 0.0).rgb) * w;
  }
  return vec4f(sum, 1.0);`}
}

${DISPLAY}${LAST_RGB}@fragment fn last(in: Out) -> @location(0) vec4f {
  return vec4f(lastRgb(in, 1.0), 1.0);
}
`
