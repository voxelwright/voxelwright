// WGSL of the hardware UI pass (#1360). No DOM, no device: strings only, so Node can import and validate them.
//
// Two programs:
// - `down`: builds a small rgba16float mip pyramid of the scene's pre-tonemap HDR picture (a quarter of the target,
//   then halves). Frosted resin, HDR scatter and the perimeter light probes read it; the sharp refraction reads the
//   scene itself, so flat glass centres stay crisp.
// - `ui`: one instanced quad per primitive (primitives.ts), drawn over the tonemapped picture. Each fragment is shaded
//   in the scene's own linear HDR units and mapped through the picture's display transform (`displayColor`, given by
//   the caller: glow.ts `DISPLAY_TRANSFORM_WGSL` in the engine) at the picture's exposure, so light seen through the
//   glass is the light the world shows.
//
// Optics, all analytical per pixel:
// - shapes are signed distances (rounded or chamfered boxes, circles) whose gradient gives the bevel normal;
// - Snell refraction through that normal (`refract`, IOR from the theme) offsets the scene lookup, so light bends and
//   compresses on chamfers and corners and not across flat centres; dispersion splits R and B by IOR only where the
//   bevel is steep, never over a flat face where the DOM's legends sit;
// - Beer-Lambert `exp(-sigma * thickness)` with thicker walls and bosses; an encased PCB drawn behind the surface at a
//   refracted parallax; Schlick Fresnel for the surface reflection, which looks up the scene just beyond the edge the
//   normal faces (the perimeter probe), so a streetlamp or a siren beside a panel lights that panel's rim.
//
// - a studio light in front of the screen (`STUDIO_KEY`, `STUDIO_AMB`), set relative to the display's white rather than
//   to the scene, as a floor under the scene's own light: over a black street or a dark neon podium the hardware keeps
//   the level it has on a desk, and in daylight the scene's light, when brighter, wins. Its key adds a Blinn-Phong
//   highlight, so bevels and the cap's top edge separate from their sockets even where the probes see nothing.
//
// Rules from the raw-webgpu skill: no `discard`, single-exit helpers, no reserved words as names, the material
// branches behind an `override` with an explicit pipeline layout (gpu.ts).

import { CENTER_THICKNESS, LED_GAIN, WALL_THICKNESS } from './theme.ts'
import { HW_KIND } from './primitives.ts'

/** A display transform for standalone use (no engine): fitted ACES, then sRGB encoding. */
export const DEFAULT_DISPLAY_WGSL = /* wgsl */ `
fn displayColor(x: vec3f) -> vec3f {
  let c = max(x, vec3f(0.0));
  let y = clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  return select(12.92 * y, 1.055 * pow(y, vec3f(1.0 / 2.4)) - 0.055, y > vec3f(0.0031308));
}
`

/** vec4s in the `Frame` uniform. */
export const FRAME_VEC4S = 4
/** vec4s in the `Down` uniform. */
export const DOWN_VEC4S = 2

const f = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n))

export const DOWN_WGSL = /* wgsl */ `
struct Down {
  uvMax: vec2f,   // active part of the source, as a share of its texture
  uvHi: vec2f,    // half a texel inside that part
  uvLo: vec2f,    // half a texel inside the origin
  texel: vec2f,   // one source texel, in uv
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var lin: sampler;
@group(0) @binding(2) var<uniform> D: Down;

struct DownOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex fn vsDown(@builtin(vertex_index) i: u32) -> DownOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: DownOut;
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}

fn tap(uv: vec2f) -> vec3f {
  let c = textureSampleLevel(src, lin, clamp(uv, D.uvLo, D.uvHi), 0.0).rgb;
  // A NaN or a lone firefly would bloom across every pane of glass that sees it.
  return clamp(select(c, vec3f(0.0), c != c), vec3f(0.0), vec3f(64.0));
}

@fragment fn fsDown(i: DownOut) -> @location(0) vec4f {
  let s = i.uv * D.uvMax;
  let t = D.texel;
  let c = tap(s + vec2f(-t.x, -t.y)) + tap(s + vec2f(t.x, -t.y)) + tap(s + vec2f(-t.x, t.y)) + tap(s + vec2f(t.x, t.y));
  return vec4f(c * 0.25, 1.0);
}
`

const K = HW_KIND

/** The UI program around a display transform that defines `fn displayColor(x: vec3f) -> vec3f`. */
export function uiWgsl(display: string = DEFAULT_DISPLAY_WGSL): string {
  return display + /* wgsl */ `
override TRANSLUCENT: bool = false;

const LED_GAIN = ${f(LED_GAIN)};
const CENTER_T = ${f(CENTER_THICKNESS)};
const WALL_T = ${f(WALL_THICKNESS)};
const VIEW_IN = vec3f(0.0, 0.0, -1.0);
const KEY_DIR = vec3f(-0.36, -0.58, 0.73);
const EMERALD = vec3f(0.02, 0.48, 0.21);
// The most scene light a smoked aperture passes, in scene units (about 3% of the display's white at exposure 1).
const APERTURE_CAP = 0.03;
// The studio light, as a share of the display's white (divided by the exposure to put it in scene units): the key's
// level and the room's ambient floor. With them Vermilion reads about #e33d1a and paint chips near their CSS colour.
const STUDIO_KEY = 0.8;
const STUDIO_AMB = 0.12;
// Diffuse light frosted and polished resin sends back from inside its body, as a share of the light on it.
const RESIN_SCATTER = 0.6;
// The ON bezel's emerald, as a share of the display's white.
const RING_GAIN = 1.2;

struct Frame {
  targetPx: vec2f,   // target size, px
  invTarget: vec2f,
  srcUvMax: vec2f,   // active part of the scene texture
  srcUvHi: vec2f,    // half a texel inside it
  srcUvLo: vec2f,    // half a texel inside the origin
  exposure: f32,     // the picture's exposure this frame (glow.ts)
  time: f32,         // seconds, for the spectrum LEDs
  lods: f32,         // levels in the pyramid
  scale: f32,        // CSS px to target px
  pad0: f32,
  pad1: f32,
};

struct Theme {
  plate: vec4f,      // rgb plate or thin resin (linear), a = translucency
  optics: vec4f,     // ior, roughness, centre thickness, wall thickness
  sigma: vec4f,      // Beer-Lambert per reference thickness, a = PCB on
  trace: vec4f,      // PCB copper, a = brass standoffs on
  cheek: vec4f,      // side cheek / thick wall
  metal: vec4f,      // F0 of the finish, a = roughness
  cap: vec4f,        // cap face, a = translucency
  capOptics: vec4f,  // roughness, rise px, ior, brushed finish
  primary: vec4f,    // primary cap, a = translucency
  led: vec4f,        // rgb HDR LED, a = mode (0 off, 1 steady, 2 spectrum)
  led2: vec4f,       // spectrum second hue, a = wall bounce
  capSigma: vec4f,   // cap Beer-Lambert, a = glaze clear coat
};

@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var<uniform> T: Theme;
@group(0) @binding(2) var scene: texture_2d<f32>;
@group(0) @binding(3) var pyr: texture_2d<f32>;
@group(0) @binding(4) var lin: sampler;

struct PrimIn {
  @location(0) rect: vec4f,   // x, y, w, h (px)
  @location(1) shape: vec4f,  // radius, chamfer, depth, press
  @location(2) state: vec4f,  // value, led, scale, -
  @location(3) color: vec4f,  // linear rgb, a = set
  @location(4) clip: vec4f,   // x0, y0, x1, y1 (px)
  @location(5) info: vec4u,   // kind, flags, finish, order
};

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) px: vec2f,
  @location(7) @interpolate(flat) amb: vec3f,
  @location(1) @interpolate(flat) rect: vec4f,
  @location(2) @interpolate(flat) shape: vec4f,
  @location(3) @interpolate(flat) state: vec4f,
  @location(4) @interpolate(flat) color: vec4f,
  @location(5) @interpolate(flat) clip: vec4f,
  @location(6) @interpolate(flat) info: vec4u,
};

/**
 * Room round a shape for what it draws outside its rect: a drop shadow, an LED's bounce, a focus ring, a toggle's
 * bat or a fader's cap at the end of its travel. Every pixel of the quad runs the whole fragment shader, so a part
 * with nothing outside its rect gets only the pixel antialiasing needs.
 */
fn quadMargin(kind: u32, rect: vec4f, depth: f32, scale: f32) -> f32 {
  let short = min(rect.z, rect.w) * 0.5;
  var m = 1.0;
  switch kind {
    case ${K.panel}u, ${K.paintChip}u, ${K.knob}u, ${K.touchGlass}u: { m = depth * 2.0 + 2.0 * scale; }
    case ${K.keycap}u: { m = 4.0 * scale; }
    case ${K.grooveLed}u, ${K.pinholeLed}u: { m = 9.0 * scale; }
    case ${K.metalToggle}u: { m = 8.0 * scale; }
    case ${K.fader}u: { m = short * 0.5 + depth * 1.5; }
    default: { m = 1.0; }
  }
  return m;
}

@vertex fn vsUi(@builtin(vertex_index) vi: u32, p: PrimIn) -> VOut {
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u));
  let margin = quadMargin(p.info.x, p.rect, p.shape.z, max(p.state.z, 0.5));
  let px = p.rect.xy - vec2f(margin) + corner * (p.rect.zw + vec2f(2.0 * margin));
  var o: VOut;
  o.pos = vec4f(px.x * F.invTarget.x * 2.0 - 1.0, 1.0 - px.y * F.invTarget.y * 2.0, 0.0, 1.0);
  o.px = px;
  o.rect = p.rect;
  o.shape = p.shape;
  o.state = p.state;
  o.color = p.color;
  o.clip = p.clip;
  o.info = p.info;
  // The scene's mean light is the same for every pixel: read it four vertices a part, not once a pixel. The studio's
  // ambient is its floor, so a black scene still leaves the room's light on the hardware.
  o.amb = max(ambient(), vec3f(STUDIO_AMB / max(F.exposure, 1e-3)));
  return o;
}

// ---------- shapes ----------

/** Rounded box of half size b and corner radius r, cut by 45-degree chamfers of length ch. */
fn sdShape(q: vec2f, b: vec2f, r: f32, ch: f32) -> f32 {
  let d = abs(q) - b + vec2f(r);
  let box = length(max(d, vec2f(0.0))) + min(max(d.x, d.y), 0.0) - r;
  let cut = (abs(q.x) + abs(q.y) - (b.x + b.y - ch)) * 0.70710678;
  return select(box, max(box, cut), ch > 0.0);
}

/** Outward unit gradient of sdShape, by central differences. */
fn sdGrad(q: vec2f, b: vec2f, r: f32, ch: f32) -> vec2f {
  let e = 0.5;
  let g = vec2f(
    sdShape(q + vec2f(e, 0.0), b, r, ch) - sdShape(q - vec2f(e, 0.0), b, r, ch),
    sdShape(q + vec2f(0.0, e), b, r, ch) - sdShape(q - vec2f(0.0, e), b, r, ch));
  let l = length(g);
  return select(vec2f(0.0, -1.0), g / l, l > 1e-5);
}

/** Normal of a raised bevel of width w (inside, at depth -sd), tilting outward toward the edge. */
fn bevelNormal(g: vec2f, sd: f32, w: f32, steepest: f32) -> vec3f {
  let t = clamp(-sd / max(w, 0.5), 0.0, 1.0);
  let s = (1.0 - t) * (1.0 - t) * steepest;
  return normalize(vec3f(g * s, 1.0));
}

fn coverage(sd: f32) -> f32 { return clamp(0.5 - sd, 0.0, 1.0); }

fn hash21(p: vec2f) -> f32 {
  let h = dot(p, vec2f(127.1, 311.7));
  return fract(sin(h) * 43758.5453);
}

fn hwLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

// ---------- the scene behind ----------

/** Sharp scene radiance at a target pixel (pre-tonemap HDR). */
fn sceneAt(px: vec2f) -> vec3f {
  let uv = clamp(px * F.invTarget * F.srcUvMax, F.srcUvLo, F.srcUvHi);
  return textureSampleLevel(scene, lin, uv, 0.0).rgb;
}

/** Blurred scene radiance from the pyramid at level lod. */
fn pyrAt(px: vec2f, lod: f32) -> vec3f {
  let uv = clamp(px * F.invTarget, vec2f(0.0), vec2f(1.0));
  return textureSampleLevel(pyr, lin, uv, clamp(lod, 0.0, F.lods - 1.0)).rgb;
}

/** The scene's mean radiance: four taps of the pyramid's coarsest level. */
fn ambient() -> vec3f {
  let top = F.lods - 1.0;
  let t = F.targetPx;
  return (pyrAt(t * vec2f(0.25, 0.25), top) + pyrAt(t * vec2f(0.75, 0.25), top)
        + pyrAt(t * vec2f(0.25, 0.75), top) + pyrAt(t * vec2f(0.75, 0.75), top)) * 0.25;
}

/**
 * Light reflected toward the viewer by a surface of normal n. A flat face mirrors the room in front of the screen,
 * which the picture does not hold: a dim share of the ambient. A tilted face (a bevel, a chamfer, a knob's shoulder)
 * mirrors the scene beyond the edge it faces: the perimeter probe, read from the pyramid at a level that grows with
 * roughness.
 */
fn envSpec(px: vec2f, n: vec3f, rough: f32, reach: f32, amb: vec3f) -> vec3f {
  let r = reflect(VIEW_IN, n);
  let side = length(r.xy);
  let dir = select(vec2f(0.0, -1.0), r.xy / side, side > 1e-4);
  let probe = pyrAt(px + dir * reach * (0.6 + side), 1.5 + rough * (F.lods - 2.0));
  return mix(amb * 0.3, probe, clamp(side * 1.8, 0.0, 1.0));
}

fn schlick(f0: vec3f, cosT: f32) -> vec3f {
  let k = pow(1.0 - clamp(cosT, 0.0, 1.0), 5.0);
  return f0 + (vec3f(1.0) - f0) * k;
}

/** The key light's level: the scene's own, or the studio's when that is brighter (a dark scene). */
fn keyLevel(amb: vec3f) -> f32 {
  return max(clamp(hwLuma(amb) * 2.0, 0.0, 1.2), STUDIO_KEY / max(F.exposure, 1e-3));
}

/** The key light on a surface of normal n, from the upper left. */
fn keyLight(n: vec3f, amb: vec3f) -> f32 {
  return (0.35 + 0.65 * max(dot(n, normalize(KEY_DIR)), 0.0)) * keyLevel(amb);
}

/**
 * The key's highlight (normalised Blinn-Phong, lobe from roughness, Fresnel at the half vector), per unit key level.
 * A flat face sits outside the lobe; a bevel or shoulder turned toward the key catches a crisp line of it.
 */
fn keySpec(n: vec3f, rough: f32, f0: vec3f) -> vec3f {
  let h = normalize(normalize(KEY_DIR) - VIEW_IN);
  let a = max(rough * rough, 0.004);
  let sh = clamp(2.0 / (a * a) - 2.0, 4.0, 512.0);
  let d = min((sh + 2.0) * 0.15915494 * pow(max(dot(n, h), 0.0), sh), 40.0);
  return schlick(f0, h.z) * d;
}

/** Opaque lacquer, plastic or ceramic: diffuse plus a dielectric Fresnel reflection of the probes and the key. */
fn litDielectric(base: vec3f, n: vec3f, rough: f32, ao: f32, px: vec2f, reach: f32, amb: vec3f) -> vec3f {
  let fr = schlick(vec3f(0.04), n.z);
  let diffuse = base * (amb * 0.55 + vec3f(keyLight(n, amb))) * ao;
  let spec = envSpec(px, n, rough, reach, amb) * fr * (1.0 - rough * 0.6);
  return diffuse * (vec3f(1.0) - fr) + (spec + keySpec(n, rough, vec3f(0.04)) * keyLevel(amb)) * ao;
}

/** Metal lit by the studio alone: no probe, so nothing bright beside it shows in it (a toggle's state stays its own). */
fn litStudioMetal(f0: vec3f, n: vec3f, rough: f32, ao: f32, amb: vec3f, sheen: f32) -> vec3f {
  let fr = schlick(f0, n.z);
  return (fr * (amb * 0.3 + vec3f(keyLight(n, amb) * (0.25 + sheen))) + keySpec(n, rough, f0) * keyLevel(amb)) * ao;
}

/** Metal: no diffuse, coloured Fresnel reflection of the probes plus the key light's sheen. */
fn litMetal(f0: vec3f, n: vec3f, rough: f32, ao: f32, px: vec2f, reach: f32, amb: vec3f, sheen: f32) -> vec3f {
  let fr = schlick(f0, n.z);
  let env = envSpec(px, n, rough, reach, amb);
  return fr * (env + vec3f(keyLight(n, amb) * (0.25 + sheen))) * ao;
}

fn ledColor(c: vec4f, flags: u32, px: vec2f) -> vec3f {
  var base = select(T.led.rgb, c.rgb * LED_GAIN, c.a > 0.5);
  if ((flags & 16u) != 0u || T.led.a > 1.5) {
    let w = 0.5 + 0.5 * sin(F.time * 1.3 + (px.x + px.y) * 0.004);
    base = mix(base, T.led2.rgb, w);
  }
  return base;
}

// ---------- glass ----------

struct Glass { col: vec3f, tdir: vec3f };

/**
 * Light through a slab of resin whose surface normal is n: Snell refraction offsets the scene lookup by the slab's
 * thickness, with R and B split by IOR only in proportion to how steep the surface is; frost blends in the pyramid;
 * radiance above the display's white scatters into the slab; Beer-Lambert absorbs by thickness.
 */
fn glass(px: vec2f, n: vec3f, ior: f32, thick: f32, depthPx: f32, rough: f32, sigma: vec3f) -> Glass {
  var g: Glass;
  let steep = clamp(1.0 - n.z, 0.0, 1.0);
  let t = refract(VIEW_IN, n, 1.0 / ior);
  let reach = depthPx * 3.0 * thick;
  let off = t.xy / max(-t.z, 0.3) * reach;
  let spread = 0.018 * clamp(steep * 6.0, 0.0, 1.0);
  let tr = refract(VIEW_IN, n, 1.0 / (ior - spread));
  let tb = refract(VIEW_IN, n, 1.0 / (ior + spread));
  let sharp = vec3f(
    sceneAt(px + tr.xy / max(-tr.z, 0.3) * reach).r,
    sceneAt(px + off).g,
    sceneAt(px + tb.xy / max(-tb.z, 0.3) * reach).b);
  let frost = pyrAt(px + off, 0.5 + rough * 3.0);
  var through = mix(sharp, frost, clamp(rough * 1.6, 0.0, 1.0));
  // Emissives brighter than the display's white bloom inside the resin; dim areas stay quiet.
  let wide = pyrAt(px + off, 2.5);
  through += max(wide * F.exposure - vec3f(1.0), vec3f(0.0)) / max(F.exposure, 1e-3) * 0.35;
  g.col = through * exp(-sigma * thick);
  g.tdir = t;
  return g;
}

/** The encased PCB: copper traces on a grid and pads, in the slab's own coordinates; returns rgb and cover. */
fn pcb(q: vec2f, b: vec2f, scale: f32) -> vec4f {
  let cell = 22.0 * scale;
  let p = (q + b) / cell;
  let id = floor(p);
  let fp = fract(p);
  let w = 0.55 / cell * scale * 2.0;
  let hRun = step(0.58, hash21(vec2f(id.y, 3.1))) * step(abs(fp.y - 0.5), w);
  let vRun = step(0.66, hash21(vec2f(id.x, 7.7))) * step(abs(fp.x - 0.5), w);
  let jog = step(0.86, hash21(id)) * step(abs(fp.x - fp.y), w * 1.4);
  let pad = step(0.9, hash21(id + 13.0)) * step(length(fp - 0.5), 0.12);
  // Keep the board inside the walls.
  let inside = step(cell * 0.6, min(b.x - abs(q.x), b.y - abs(q.y)));
  let cover = clamp(max(max(hRun, vRun), max(jog, pad)), 0.0, 1.0) * inside;
  return vec4f(T.trace.rgb, cover * 0.75);
}

// ---------- kinds ----------

struct Shaded { col: vec3f, cov: f32, glow: vec3f, shade: f32 };

struct Prim {
  px: vec2f,
  q: vec2f,       // from the centre
  b: vec2f,       // half size
  r: f32,
  ch: f32,
  depth: f32,
  press: f32,
  value: f32,
  led: f32,
  scale: f32,
  color: vec4f,
  flags: u32,
  finish: u32,
};

fn dropShadow(sd: f32, depth: f32, strength: f32) -> f32 {
  return strength * exp(-max(sd, 0.0) / max(depth * 0.9, 1.0)) * step(0.0, sd);
}

fn shadePanel(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  let bw = max(p.depth * 0.6, 2.0 * p.scale);
  let n = bevelNormal(g, sd, bw, 2.6);
  let reach = p.depth + 18.0 * p.scale;
  let wallW = max(p.depth * 0.9, 6.0 * p.scale);
  let wall = 1.0 - smoothstep(0.0, wallW, -sd);
  var col = vec3f(0.0);
  if (TRANSLUCENT && T.plate.a > 0.5) {
    // Brass standoffs at the four corners, encased: the resin there is a boss twice as thick.
    let inset = max(p.r, p.ch * 0.7) + 9.0 * p.scale;
    let cq = abs(p.q) - (p.b - vec2f(inset));
    let boss = 1.0 - smoothstep(4.5 * p.scale, 7.5 * p.scale, length(cq));
    let post = 1.0 - smoothstep(2.4 * p.scale, 3.2 * p.scale, length(cq));
    let thick = mix(T.optics.z, T.optics.w, wall) + boss * T.optics.w;
    let gl = glass(p.px, n, T.optics.x, thick, p.depth, T.optics.y, T.sigma.rgb);
    var through = gl.col;
    // The PCB lies behind the outer surface: seen at a refracted parallax, lit by what comes through.
    let par = gl.tdir.xy / max(-gl.tdir.z, 0.3) * p.depth * 0.5;
    let board = pcb(p.q + par, p.b, p.scale);
    let lightIn = hwLuma(through) * 0.8 + hwLuma(amb) * 0.25;
    through = mix(through, board.rgb * lightIn * (1.0 - wall * 0.5), board.a * T.sigma.a);
    let brass = litMetal(T.metal.rgb, normalize(vec3f((cq / max(length(cq), 1e-3)) * 0.8, 1.0)), T.metal.a, 1.0, p.px, reach, amb, 0.4);
    through = mix(through, brass, post * T.trace.a);
    // Over a dark backdrop the resin still glows its own colour with the studio light it scatters back (deeper where
    // the wall is thick); over a bright one the light through it is the brighter and wins.
    let body = mix(T.plate.rgb, T.cheek.rgb, wall * 0.6) * (amb * 0.55 + vec3f(keyLight(n, amb))) * RESIN_SCATTER;
    through = max(through, body);
    let fr = schlick(vec3f(0.04), n.z);
    col = through * (vec3f(1.0) - fr) + envSpec(p.px, n, T.optics.y, reach, amb) * fr
      + keySpec(n, T.optics.y, vec3f(0.04)) * keyLevel(amb);
  } else {
    // Opaque: plate face, the side cheek a rim band (walnut grain, titanium, glaze), bevel catching the probes.
    let cheekW = max(p.depth * 0.8, 5.0 * p.scale);
    let cheek = 1.0 - smoothstep(cheekW - 1.0, cheekW, -sd);
    let grain = 0.85 + 0.15 * sin(p.q.x * 0.9 / p.scale + 3.0 * sin(p.q.y * 0.05 / p.scale));
    let base = mix(T.plate.rgb, T.cheek.rgb * grain, cheek);
    col = litDielectric(base, n, T.optics.y, 1.0, p.px, reach, amb);
    // Glaze: a clear coat over the ceramic.
    col += envSpec(p.px, n, 0.05, reach, amb) * schlick(vec3f(0.04), n.z) * T.capSigma.a;
  }
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(sdShape(p.q - vec2f(0.0, p.depth * 0.5), p.b, p.r, p.ch), p.depth, 0.45);
  return o;
}

/** A milled socket: walls slope in, the floor sits in their shadow, its LED bounces off the walls. */
fn shadeSocket(p: Prim, sd: f32, g: vec2f, amb: vec3f, lit: f32) -> vec3f {
  let wallW = max(p.depth * 0.8, 2.0 * p.scale);
  let t = clamp(-sd / wallW, 0.0, 1.0);
  let n = normalize(vec3f(-g * (1.0 - t) * 1.6, 1.0));
  let ao = mix(0.32, 0.62, t);
  var floorCol = T.plate.rgb * 0.5;
  if (TRANSLUCENT && T.plate.a > 0.5) {
    floorCol = glass(p.px, vec3f(0.0, 0.0, 1.0), T.optics.x, T.optics.w, p.depth, T.optics.y, T.sigma.rgb).col;
  }
  var col = litDielectric(floorCol, n, 0.5, ao, p.px, p.depth + 8.0 * p.scale, amb);
  // The LED sits at the socket's south edge: tight bounce off the walls, strongest close to it.
  let south = (p.b.y - p.q.y) / max(p.b.y * 2.0, 1.0);
  let bounce = exp(-south * 4.0) * (1.0 - t * 0.4) * T.led2.a * 2.5;
  col += ledColor(p.color, p.flags, p.px) * lit * bounce;
  return col;
}

fn shadeCavity(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  var col = shadeSocket(p, sd, g, amb, p.led);
  // The lip catches the light the edge faces.
  let lip = 1.0 - smoothstep(0.0, 1.5 * p.scale, -sd);
  col += envSpec(p.px, normalize(vec3f(g * 1.5, 1.0)), 0.2, p.depth + 12.0 * p.scale, amb) * 0.08 * lip;
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}

fn shadeKeycap(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  // Pressed, the cap drops along Z: seen from the front it shrinks a little into its socket, its shadow shortens
  // and the socket's lip covers more of its edge.
  let gap = (2.0 + p.press * 1.0) * p.scale;
  let cb = p.b - vec2f(gap);
  let cr = max(p.r - gap * 0.5, 0.0);
  let cch = max(p.ch - gap * 0.4, 0.0);
  let csd = sdShape(p.q, cb, cr, cch);
  let cg = sdGrad(p.q, cb, cr, cch);
  let rise = max(T.capOptics.y * p.scale * (1.0 - p.press), 0.25);
  let isActive = (p.flags & 2u) != 0u;
  let primary = (p.flags & 1u) != 0u;
  // The socket and the cap's shadow on its floor.
  var col = shadeSocket(p, sd, g, amb, p.led);
  col *= 1.0 - 0.6 * exp(-max(csd, 0.0) / rise) * step(0.0, csd);
  // The cap: a dished top and a rounded shoulder.
  let shoulder = 3.0 * p.scale;
  let dish = clamp(length(p.q / max(cb, vec2f(1.0))), 0.0, 1.0);
  let dq = p.q / max(cb, vec2f(1.0));
  var n = bevelNormal(cg, csd, shoulder, 2.2);
  n = normalize(n + vec3f(-dq * 0.08 * (1.0 - dish), 0.0));
  let capBase = select(T.cap.rgb, T.primary.rgb, primary);
  let capTrans = select(T.cap.a, T.primary.a, primary);
  let lip = 1.0 - smoothstep(0.0, 4.0 * p.scale, -csd);
  let ao = (1.0 - 0.18 * p.press) * (1.0 - 0.45 * p.press * lip);
  var cap = litDielectric(capBase * select(1.0, 0.86, isActive), n, T.capOptics.x, ao, p.px, p.depth + 10.0 * p.scale, amb);
  if (TRANSLUCENT && capTrans > 0.05) {
    let gl = glass(p.px, n, T.capOptics.z, mix(0.6, 1.2, 1.0 - smoothstep(0.0, shoulder * 2.0, -csd)), p.depth, T.capOptics.x, T.capSigma.rgb);
    // The stem's cross shows through frosted resin as a softer, darker silhouette.
    let arm = min(cb.x, cb.y) * 0.34;
    let stem = max(step(abs(p.q.x), arm * 0.22) * step(abs(p.q.y), arm), step(abs(p.q.y), arm * 0.22) * step(abs(p.q.x), arm));
    // Frosted resin scatters the studio light back in its own colour, so a cap over a black scene is still jade.
    let body = capBase * (amb * 0.55 + vec3f(keyLight(n, amb))) * RESIN_SCATTER;
    var through = max(gl.col, body) * (1.0 - 0.45 * stem);
    // The key's own LED lights the resin from inside.
    through += ledColor(p.color, p.flags, p.px) * p.led * 0.08 * (1.0 - dish * 0.5);
    let fr = schlick(vec3f(0.04), n.z);
    cap = mix(cap, through * (vec3f(1.0) - fr) + envSpec(p.px, n, T.capOptics.x, p.depth + 10.0 * p.scale, amb) * fr, capTrans) * ao;
  }
  // Glazed ceramic wears a clear coat.
  cap += envSpec(p.px, n, 0.04, p.depth + 10.0 * p.scale, amb) * schlick(vec3f(0.04), n.z) * T.capSigma.a * 0.6;
  // The cap's top edge catches the key: a crisp rim, brightest where it faces the light, darkest opposite, so a row of
  // dark caps reads as caps rather than one strip.
  let facing = max(dot(cg, normalize(KEY_DIR.xy)), 0.0);
  let rim = 1.0 - smoothstep(0.5 * p.scale, 1.6 * p.scale, -csd);
  cap += vec3f(rim * (0.25 + 0.75 * facing) * 0.12 * keyLevel(amb) * ao);
  let inCap = coverage(csd);
  col = mix(col, cap, inCap);
  // Focus ring, outside the socket.
  let ring = (1.0 - smoothstep(0.0, 1.5 * p.scale, abs(sd - 1.5 * p.scale))) * select(0.0, 1.0, (p.flags & 8u) != 0u);
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(ring) * 1.4;
  o.shade = 0.0;
  return o;
}

fn shadeLed(p: Prim, amb: vec3f, isRound: bool) -> Shaded {
  var o: Shaded;
  let rr = select(p.r, min(p.b.x, p.b.y), isRound);
  let sd = sdShape(p.q, p.b, rr, 0.0);
  let g = sdGrad(p.q, p.b, rr, 0.0);
  let lc = ledColor(p.color, p.flags, p.px);
  // A milled channel: always there, dark when off.
  let across = select(abs(p.q.y) / max(p.b.y, 0.5), abs(p.q.x) / max(p.b.x, 0.5), p.b.y > p.b.x);
  let core = select(exp(-across * across * 3.0), exp(-dot(p.q, p.q) / max(rr * rr * 0.6, 0.25)), isRound);
  var col = shadeSocket(p, sd, g, amb, 0.0) * 0.45;
  col += lc * p.led * (0.25 + 1.1 * core);
  o.col = col;
  o.cov = coverage(sd);
  // Local bounce onto the walls and plate round the groove.
  o.glow = lc * p.led * T.led2.a * 1.6 * exp(-max(sd, 0.0) / (3.0 * p.scale)) * step(0.0, sd);
  o.shade = 0.0;
  return o;
}

fn shadeKnob(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let R = min(p.b.x, p.b.y);
  let rho = length(p.q);
  let sd = rho - R;
  let dir = select(vec2f(0.0, -1.0), p.q / rho, rho > 1e-3);
  let phi = atan2(p.q.y, p.q.x);
  // Shoulder and knurled skirt, then the spun top whose fine rings give the circular sheen.
  let rim = 1.0 - smoothstep(R * 0.78, R * 0.82, rho);
  let knurl = (1.0 - rim) * sin(phi * 48.0) * 0.35;
  var n = bevelNormal(dir, sd, R * 0.2, 2.4);
  n = normalize(n + vec3f(vec2f(-dir.y, dir.x) * knurl, 0.0));
  let rings = sin(rho / p.scale * 2.2) * 0.04 * rim;
  n = normalize(n + vec3f(dir * rings, 0.0));
  let spun = 0.5 + 0.5 * cos(2.0 * (phi - 0.75));
  let sheen = select(spun * rim, spun, T.capOptics.w > 0.5);
  var col = litMetal(T.metal.rgb, n, T.metal.a, 1.0, p.px, p.depth + 14.0 * p.scale, amb, sheen);
  // The pointer: an LED pip along the turn, 270 degrees from 7:30 to 4:30.
  let a = (p.value * 270.0 - 135.0) * 0.017453293;
  let axis = vec2f(sin(a), -cos(a));
  let along = dot(p.q, axis);
  let off = abs(dot(p.q, vec2f(-axis.y, axis.x)));
  let pointer = step(off, 1.2 * p.scale) * step(R * 0.4, along) * step(along, R * 0.74);
  col = mix(col, ledColor(p.color, p.flags, p.px) * max(p.led, 0.35), pointer);
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(length(p.q - vec2f(0.0, p.depth * 0.6)) - R, p.depth, 0.5);
  return o;
}

/**
 * A machined toggle as the podium's CSS draws it: an opaque collar (34 px), a bezel ring inset 3 px, a dark well and an
 * 8 x 19 px bat thrown up when ON, dropped and foreshortened when OFF. Every part is opaque metal lit by the studio
 * alone: a bright light beside it never shows through it or in it, so only the emerald bezel says ON.
 */
fn shadeToggle(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let R = min(p.b.x, p.b.y);
  let rho = length(p.q);
  let on = p.value > 0.5;
  let vertical = p.b.y >= p.b.x || (p.flags & 4u) != 0u;
  let dir = select(vec2f(0.0, -1.0), p.q / rho, rho > 1e-3);
  // The collar's lip and floor: dark brushed metal.
  let collarN = bevelNormal(dir, rho - R, R * 0.14, 1.4);
  var col = litStudioMetal(T.metal.rgb * 0.3, collarN, 0.45, 1.0, amb, 0.15);
  // The bezel ring: dark and unlit OFF, emerald ON.
  let ringBand = 1.0 - smoothstep(R * 0.06, R * 0.1, abs(rho - R * 0.84));
  let rn = normalize(vec3f(dir * clamp((rho - R * 0.84) / (R * 0.1), -1.0, 1.0) * 1.2, 1.0));
  let ringOff = litStudioMetal(vec3f(0.03), rn, 0.5, 1.0, amb, 0.1);
  let ringOn = litStudioMetal(mix(T.metal.rgb, EMERALD, 0.8), rn, 0.3, 1.0, amb, 0.3) + EMERALD * (RING_GAIN / max(F.exposure, 1e-3));
  col = mix(col, select(ringOff, ringOn, on), ringBand);
  // The well inside the ring, lit from the top.
  let well = 1.0 - smoothstep(R * 0.7, R * 0.75, rho);
  var wellCol = vec3f(0.01) * (amb * 0.55 + vec3f(keyLight(vec3f(0.0, 0.0, 1.0), amb))) * (0.55 + 0.45 * clamp(-p.q.y / R + 0.5, 0.0, 1.0));
  // The bat: a brushed capsule along the throw (up or +x ON). A slide's longer slot lengthens its travel.
  let up = select(vec2f(1.0, 0.0), vec2f(0.0, -1.0), vertical);
  let ext = max(max(p.b.x, p.b.y) - R, 0.0);
  let s0 = select(-0.49 * R - ext, -0.12 * R, on);
  let s1 = select(0.01 * R, 0.59 * R + ext, on);
  let along = clamp(dot(p.q, up), s0, s1);
  let tipAt = select(s0, s1, on);
  let toTip = abs(along - tipAt) / max(s1 - s0, 1e-3);
  let w = R * mix(0.21, 0.24, toTip);
  let toBat = p.q - up * along;
  let batSd = length(toBat) - w;
  let side = vec2f(-up.y, up.x);
  let across = clamp(dot(toBat, side) / w, -1.0, 1.0);
  let bn = normalize(vec3f(side * across, sqrt(max(1.0 - across * across, 0.05))));
  let grain = 0.9 + 0.1 * hash21(vec2f(floor(dot(p.q, side) / (0.5 * p.scale)), 3.0));
  var bat = litStudioMetal(T.metal.rgb * grain, bn, max(T.metal.a, 0.28), 1.0, amb, 0.6 * select(1.0, 1.6, T.capOptics.w > 0.5));
  // The polished ball at the free end.
  let ball = 1.0 - smoothstep(w * 0.35, w * 0.7, length(p.q - up * (tipAt - select(-0.5, 0.5, on) * w)));
  bat += vec3f(ball * 0.35 * keyLevel(amb));
  // The bat's shadow falls on the well below it.
  let shadowSd = length(p.q - vec2f(0.0, 0.18 * R) - up * clamp(dot(p.q - vec2f(0.0, 0.18 * R), up), s0, s1)) - w;
  wellCol *= 1.0 - 0.6 * exp(-max(shadowSd, 0.0) / (2.0 * p.scale));
  col = mix(col, wellCol, well);
  let batCov = coverage(batSd);
  col = mix(col, bat, batCov);
  o.col = col;
  o.cov = max(coverage(rho - R), batCov);
  // ON: the emerald bezel's halo on the plate round the collar.
  o.glow = EMERALD * (RING_GAIN * 0.35 / max(F.exposure, 1e-3)) * exp(-max(rho - R, 0.0) / (3.0 * p.scale)) * select(0.0, 1.0, on);
  o.shade = 0.0;
  return o;
}

fn shadeFader(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let vertical = p.b.y > p.b.x || (p.flags & 4u) != 0u;
  // Work in a frame where the travel runs along +x.
  let q = select(p.q, vec2f(-p.q.y, p.q.x), vertical);
  let b = select(p.b, p.b.yx, vertical);
  let slot = vec2f(b.x, max(b.y * 0.22, 1.5 * p.scale));
  let sd = sdShape(q, slot, slot.y, 0.0);
  let g = sdGrad(q, slot, slot.y, 0.0);
  var col = shadeSocket(p, sd, select(g, vec2f(g.y, -g.x), vertical), amb, 0.0) * 0.6;
  // The lit fill runs from the start to the value.
  let pos = -b.x + p.value * 2.0 * b.x;
  let fill = step(q.x, pos) * (1.0 - smoothstep(0.0, slot.y, abs(q.y)));
  col += ledColor(p.color, p.flags, p.px) * max(p.led, 0.6) * fill * 0.9;
  // The carriage cap.
  let capB = vec2f(max(b.y * 0.42, 3.0 * p.scale), b.y);
  let tq = q - vec2f(pos, 0.0);
  let tsd = sdShape(tq, capB, 2.0 * p.scale, 0.0);
  let tg = sdGrad(tq, capB, 2.0 * p.scale, 0.0);
  let tn = bevelNormal(tg, tsd, 2.5 * p.scale, 2.0);
  let tn2 = select(tn, vec3f(tn.y, -tn.x, tn.z), vertical);
  var thumb = litMetal(T.metal.rgb, tn2, T.metal.a, 1.0, p.px, p.depth + 10.0 * p.scale, amb, 0.4);
  thumb *= 1.0 - 0.6 * step(abs(tq.x), 0.7 * p.scale);
  let tc = coverage(tsd);
  col = mix(col, thumb, tc);
  o.col = col;
  o.cov = max(coverage(sd), tc);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(sdShape(tq - vec2f(0.0, p.depth * 0.4), capB, 2.0 * p.scale, 0.0), p.depth, 0.4);
  return o;
}

fn shadeRoller(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let vertical = p.b.y > p.b.x || (p.flags & 4u) != 0u;
  let q = select(p.q, vec2f(-p.q.y, p.q.x), vertical);
  let b = select(p.b, p.b.yx, vertical);
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  // A cylinder lying across the channel, ridges rolling with the scroll.
  let across = clamp(q.y / max(b.y, 1.0), -0.98, 0.98);
  let period = 4.0 * p.scale;
  let ridge = sin((q.x + p.value * period * 40.0) / period * 6.2831853);
  let up = sqrt(1.0 - across * across);
  let nl = normalize(vec3f(ridge * 0.25, across, up));
  let n = select(nl, vec3f(-nl.y, nl.x, nl.z), vertical);
  let ends = smoothstep(0.0, 6.0 * p.scale, b.x - abs(q.x));
  let col = litDielectric(T.cap.rgb, n, T.capOptics.x, mix(0.35, 1.0, ends) * (0.55 + 0.45 * up), p.px, p.depth + 8.0 * p.scale, amb);
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}

fn shadeChip(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  var n = bevelNormal(g, sd, 2.0 * p.scale, 2.0);
  let paint = select(T.primary.rgb, p.color.rgb, p.color.a > 0.5);
  let reach = p.depth + 12.0 * p.scale;
  var rough = 0.03;
  var coat = 1.0;
  var f0 = vec3f(0.04);
  var base = paint;
  if (p.finish == 1u) { rough = 0.9; coat = 0.0; }
  if (p.finish == 2u) {
    // Metallic flake: sparkling cells tinted by the paint.
    let cell = floor(p.q / (1.5 * p.scale));
    let flake = hash21(cell);
    n = normalize(n + vec3f((vec2f(hash21(cell + 3.0), hash21(cell + 5.0)) - 0.5) * 0.5, 0.0));
    f0 = mix(vec3f(0.04), paint, 0.6) * (0.7 + 0.6 * flake);
    base = paint * 0.55;
  }
  if (p.finish == 3u) {
    // Pearl: the hue drifts toward its complement as the surface turns away.
    base = mix(paint, paint.gbr * 0.9 + vec3f(0.05), (1.0 - n.z) * 3.0 + 0.12 * (p.q.x + p.q.y) / max(p.b.x + p.b.y, 1.0));
  }
  if (p.finish == 4u) { rough = 0.35; coat = 0.5; }
  if (p.finish == 5u) {
    let streak = hash21(vec2f(floor(p.q.y / (0.7 * p.scale)), 1.0));
    n = normalize(n + vec3f(0.0, (streak - 0.5) * 0.15, 0.0));
    f0 = mix(vec3f(0.04), paint, 0.8);
    base = paint * 0.4;
    rough = 0.3;
  }
  var col = litDielectric(base, n, rough, 1.0, p.px, reach, amb);
  col += envSpec(p.px, n, rough, reach, amb) * schlick(f0, n.z) * (0.4 + coat);
  // The clear coat's (or the flake's) highlight of the studio key along the chip's upper-left bevel.
  col += keySpec(n, max(rough, 0.08), f0) * keyLevel(amb) * (0.4 + coat);
  // Selected: a ring of the LED colour round the chip.
  let sel = select(0.0, 1.0, (p.flags & 2u) != 0u) * (1.0 - smoothstep(0.0, 1.2 * p.scale, abs(sd + 1.2 * p.scale)));
  col = mix(col, ledColor(vec4f(0.0), p.flags, p.px), sel);
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(sdShape(p.q - vec2f(0.0, 1.5 * p.scale), p.b, p.r, p.ch), p.depth, 0.35);
  return o;
}

// A window presents the source picture inside a physical frame. Glass above it
// samples the same picture, so resizing a lens never changes the camera crop.
fn shadeSceneWindow(p: Prim) -> Shaded {
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let rim = smoothstep(0.0, p.depth, -sd);
  let col = mix(vec3f(0.012, 0.015, 0.017), sceneAt(p.px), rim);
  return Shaded(col, coverage(sd), vec3f(0.0), 0.0);
}

fn shadeTouchGlass(p: Prim, amb: vec3f) -> Shaded {
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  let edge = 1.0 - smoothstep(0.0, p.depth, -sd);
  let n = bevelNormal(g, sd, p.depth, 1.25);
  let frost = glass(p.px, n, 1.52, 0.55, p.depth, 0.42, vec3f(0.15, 0.08, 0.04));
  let tint = mix(vec3f(0.022, 0.032, 0.042), p.color.rgb, p.color.a);
  let reflection = envSpec(p.px, n, 0.18, p.depth * 4.0, amb) * schlick(vec3f(0.04), n.z);
  let drive = max(p.press, p.led);
  let col = mix(frost.col, tint, 0.55) + reflection + tint * drive * 0.35
    + vec3f(0.10, 0.12, 0.13) * edge * (1.0 + drive);
  return Shaded(col, coverage(sd), tint * edge * drive * 0.25, dropShadow(sd, p.depth, 0.28));
}

fn shadeAperture(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  let lipW = 2.0 * p.scale;
  let t = clamp(-sd / lipW, 0.0, 1.0);
  let n = normalize(vec3f(-g * (1.0 - t) * 2.0, 1.0));
  // Dark smoked glass set into the plate (OLED wells, readouts, the wheel's hub): it stays dark over a sunlit street
  // so its legends read anywhere. A translucent build lets a trace of the world through, capped well below grey.
  var behind = T.plate.rgb * 0.04;
  if (TRANSLUCENT && T.plate.a > 0.5) { behind = min(sceneAt(p.px) * 0.05, vec3f(APERTURE_CAP)); }
  // The top lip shades the well.
  let top = smoothstep(0.0, 10.0 * p.scale, p.q.y + p.b.y);
  let fr = schlick(vec3f(0.04), n.z);
  let col = behind * (0.5 + 0.5 * top) + envSpec(p.px, n, 0.05, p.depth + 8.0 * p.scale, amb) * fr * 0.6;
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}

@fragment fn fsUi(i: VOut) -> @location(0) vec4f {
  var p: Prim;
  p.px = i.px;
  p.b = i.rect.zw * 0.5;
  p.q = i.px - (i.rect.xy + p.b);
  p.r = i.shape.x;
  p.ch = i.shape.y;
  p.depth = i.shape.z;
  p.press = i.shape.w;
  p.value = i.state.x;
  p.led = i.state.y;
  p.scale = max(i.state.z, 0.5);
  p.color = i.color;
  p.flags = i.info.y;
  p.finish = i.info.z;
  let amb = i.amb;
  var s: Shaded;
  switch i.info.x {
    case ${K.panel}u: { s = shadePanel(p, amb); }
    case ${K.cavity}u: { s = shadeCavity(p, amb); }
    case ${K.keycap}u: { s = shadeKeycap(p, amb); }
    case ${K.grooveLed}u: { s = shadeLed(p, amb, false); }
    case ${K.pinholeLed}u: { s = shadeLed(p, amb, true); }
    case ${K.knob}u: { s = shadeKnob(p, amb); }
    case ${K.metalToggle}u: { s = shadeToggle(p, amb); }
    case ${K.fader}u: { s = shadeFader(p, amb); }
    case ${K.roller}u: { s = shadeRoller(p, amb); }
    case ${K.paintChip}u: { s = shadeChip(p, amb); }
    case ${K.aperture}u: { s = shadeAperture(p, amb); }
    case ${K.sceneWindow}u: { s = shadeSceneWindow(p); }
    case ${K.touchGlass}u: { s = shadeTouchGlass(p, amb); }
    default: { s.col = vec3f(0.0); s.cov = 0.0; s.glow = vec3f(0.0); s.shade = 0.0; }
  }
  let inClip = step(i.clip.x, i.px.x) * step(i.px.x, i.clip.z) * step(i.clip.y, i.px.y) * step(i.px.y, i.clip.w);
  let cov = clamp(s.cov, 0.0, 1.0) * inClip;
  let shade = clamp(s.shade, 0.0, 1.0) * inClip * (1.0 - cov);
  let e = max(F.exposure, 1e-4);
  let surface = displayColor(max(s.col, vec3f(0.0)) * e);
  let zero = displayColor(vec3f(0.0));
  let glow = max(displayColor(max(s.glow, vec3f(0.0)) * e) - zero, vec3f(0.0)) * inClip * (1.0 - cov);
  // Premultiplied: the surface replaces what is behind by its cover, the shadow darkens, the bounce adds.
  return vec4f(surface * cov + glow, cov + shade);
}
`
}

