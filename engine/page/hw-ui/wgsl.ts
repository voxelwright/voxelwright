// WGSL of the hardware UI pass (#1360). No DOM, no device: strings only, so Node can import and validate them.
//
// Two programs:
// - `down`: builds a small rgba16float mip pyramid of the scene's pre-tonemap HDR picture (a quarter of the target,
//   then halves). Frosted resin, HDR scatter and the perimeter light probes read it; the sharp refraction reads the
//   scene itself, so flat glass centres stay crisp.
// - `ui`: powered guides on clear hardware first scatter into a shared light field. One instanced quad per
//   primitive (primitives.ts) then draws over the tonemapped picture. Each fragment is shaded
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

import { BOARD_ASPECT } from './board.ts'
import { CENTER_THICKNESS, LED_GAIN, WALL_THICKNESS } from './theme.ts'
import { HW_FLAG, HW_KIND } from './primitives.ts'

/** A display transform for standalone use (no engine): fitted ACES, then sRGB encoding. */
export const DEFAULT_DISPLAY_WGSL = /* wgsl */ `
fn displayColor(x: vec3f) -> vec3f {
  let c = max(x, vec3f(0.0));
  let y = clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  return select(12.92 * y, 1.055 * pow(y, vec3f(1.0 / 2.4)) - 0.055, y > vec3f(0.0031308));
}
`

/** vec4s in the `Frame` uniform. */
export const FRAME_VEC4S = 7
const PROBE_STEP = 16
export const COVER_TILE = PROBE_STEP * 2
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

@group(0) @binding(3) var dst: texture_storage_2d<rgba16float, write>;

fn tap(uv: vec2f) -> vec3f {
  let c = textureSampleLevel(src, lin, clamp(uv, D.uvLo, D.uvHi), 0.0).rgb;
  // A NaN or a lone firefly would bloom across every pane of glass that sees it.
  return clamp(select(c, vec3f(0.0), c != c), vec3f(0.0), vec3f(64.0));
}

@compute @workgroup_size(8, 8)
fn down(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(dst);
  if (any(id.xy >= dims)) { return; }
  let s = ((vec2f(id.xy) + 0.5) / vec2f(dims)) * D.uvMax;
  let t = D.texel;
  let c = tap(s + vec2f(-t.x, -t.y)) + tap(s + vec2f(t.x, -t.y)) + tap(s + vec2f(-t.x, t.y)) + tap(s + vec2f(t.x, t.y));
  textureStore(dst, id.xy, vec4f(c * 0.25, 1.0));
}
`

const guideRadius = 38
const guideAxis = 0.50
const guideAxisLong = 1.42
const insertRadius = 18
// A receiving key samples its foot, up to one skirt plus a shoulder
// away from the affected pixel. Also include the bilinear filter.
export const GUIDE_PAD_LONG = Math.ceil(guideRadius / guideAxis) + 16
export const GUIDE_PAD_SHORT = Math.ceil(guideRadius / guideAxisLong) + 16
export const INSERT_PAD = Math.ceil(insertRadius) + 16
export const GUIDE_PADDING = Math.max(GUIDE_PAD_LONG, INSERT_PAD)

const K = HW_KIND

// Each entry point reaches only its own material routines. The CPU picks
// consecutive runs in paint order, including when a key overlaps a well.
export const MATERIALS = ['Panel', 'Well', 'Key', 'Lamp', 'Control'] as const
export function materialIndex(kind: number): number {
  switch (kind) {
    case K.panel: return 0
    case K.cavity: return 1
    case K.keycap: return 2
    case K.grooveLed: case K.pinholeLed: return 3
    default: return 4
  }
}


/** The UI program around a display transform that defines `fn displayColor(x: vec3f) -> vec3f`. */
export function uiWgsl(display: string = DEFAULT_DISPLAY_WGSL, output: 'rgba8unorm' | 'bgra8unorm' = 'rgba8unorm'): string {
  return display + /* wgsl */ `
override TRANSLUCENT: bool = false;
override BAKE: bool = false;

const LED_GAIN = ${f(LED_GAIN)};
const PRIMARY = ${HW_FLAG.primary}u;
const GUIDED = ${HW_FLAG.emitter}u;
const UPRIGHT = ${HW_FLAG.upright}u;
const LOW_KEY = ${HW_FLAG.low}u;
const CENTER_T = ${f(CENTER_THICKNESS)};
const WALL_T = ${f(WALL_THICKNESS)};
const VIEW_IN = vec3f(0.0, 0.0, -1.0);
const KEY_DIR = vec3f(-0.36, -0.58, 0.73);
const KEY_N = normalize(KEY_DIR);
const KEY_H = normalize(KEY_N - VIEW_IN);
const KEY_N_XY = normalize(KEY_DIR.xy);
const EMERALD = vec3f(0.02, 0.48, 0.21);
// The most scene light a smoked aperture passes, in scene units (about 3% of the display's white at exposure 1).
const APERTURE_CAP = 0.03;
// The studio light, as a share of the display's white (divided by the exposure to put it in scene units): the key's
// level and the room's ambient floor. With them Vermilion reads about #e33d1a and paint chips near their CSS colour.
const STUDIO_KEY = 0.8;
const STUDIO_AMB = 0.12;
// Diffuse light frosted and polished resin sends back from inside its body, as a share of the light on it.
const RESIN_SCATTER = 0.6;
// Return through the switch body and the shallower tab backing.
const KEY_RETURN = 1.35;
const TAB_RETURN = 1.52;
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
  caseTop: f32,
  caseHeight: f32,
  live: vec4f,       // x: exposure, y: reciprocal exposure, independent of the static layer
  coverLeft: vec4f,  // inclusive first tile, exclusive end tile
  coverRight: vec4f,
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
@group(0) @binding(5) var boardMap: texture_2d<f32>;
@group(0) @binding(6) var incident: texture_2d<f32>;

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
    case ${K.fader}u: { m = max(short * 0.5, 10.0 * scale) + depth * 1.5; }
    default: { m = 1.0; }
  }
  return m;
}

@vertex fn vsUi(@builtin(vertex_index) vi: u32, p: PrimIn) -> VOut {
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u));
  let margin = quadMargin(p.info.x, p.rect, p.shape.z, max(p.state.z, 0.5));
  // Clip in the vertex stage so a scrolled bank cannot shade hidden keys.
  let lo = max(p.rect.xy - vec2f(margin), floor(p.clip.xy));
  let hi = min(p.rect.xy + p.rect.zw + vec2f(margin), ceil(p.clip.zw));
  let px = lo + corner * max(hi - lo, vec2f(0.0));
  var o: VOut;
  let z = select(0.0, f32(p.info.w + 1u) / 2048.0, BAKE);
  o.pos = vec4f(px.x * F.invTarget.x * 2.0 - 1.0, 1.0 - px.y * F.invTarget.y * 2.0, z, 1.0);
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

/** Analytic derivative of the same rounded box and diagonal cut as sdShape.
 * Four extra distance evaluations on every shoulder used to dominate small keys. */
fn sdGrad(q: vec2f, b: vec2f, r: f32, ch: f32) -> vec2f {
  let d = abs(q) - b + vec2f(r);
  let roundQ = max(d, vec2f(0.0));
  let rad = length(roundQ);
  let axis = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), d.x > d.y);
  let grad = select(axis, roundQ / max(rad, 1e-5), rad > 1e-5);
  let box = rad + min(max(d.x, d.y), 0.0) - r;
  let cut = (abs(q.x) + abs(q.y) - (b.x + b.y - ch)) * 0.70710678;
  return sign(q) * select(grad, vec2f(0.70710678), ch > 0.0 && cut > box);
}

/** Normal of a raised bevel of width w (inside, at depth -sd), tilting outward toward the edge. */
fn bevelNormal(g: vec2f, sd: f32, w: f32, steepest: f32) -> vec3f {
  let t = clamp(-sd / max(w, 0.5), 0.0, 1.0);
  let s = (1.0 - t) * (1.0 - t) * steepest;
  return normalize(vec3f(g * s, 1.0));
}

fn coverage(sd: f32) -> f32 { return clamp(0.5 - sd, 0.0, 1.0); }

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * 0.1031);
  q += vec2f(dot(q, q.yx + 33.33));
  return fract((q.x + q.y) * q.x);
}

fn hwLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

// ---------- the scene behind ----------

/** Sharp scene radiance at a target pixel (pre-tonemap HDR). */
fn sceneAt(px: vec2f) -> vec3f {
  if (BAKE) { return vec3f(0.0); }
  let uv = clamp(px * F.invTarget * F.srcUvMax, F.srcUvLo, F.srcUvHi);
  return textureSampleLevel(scene, lin, uv, 0.0).rgb;
}

/** Blurred scene radiance from the pyramid at level lod. */
fn pyrAt(px: vec2f, lod: f32) -> vec3f {
  if (BAKE) { return vec3f(0.0); }
  let uv = clamp(px * F.invTarget, vec2f(0.0), vec2f(1.0));
  return textureSampleLevel(pyr, lin, uv, clamp(lod, 0.0, F.lods - 1.0)).rgb;
}

/** The scene's mean radiance: four taps of the pyramid's coarsest level. */
fn ambient() -> vec3f {
  if (BAKE) { return vec3f(0.0); }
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
  if (side < 1e-5) { return amb * 0.3; }
  if (BAKE) { return amb * (0.3 * (1.0 - clamp(side * 1.8, 0.0, 1.0))); }
  let dir = r.xy / side;
  let probe = pyrAt(px + dir * reach * (0.6 + side), 1.5 + rough * (F.lods - 2.0));
  return mix(amb * 0.3, probe, clamp(side * 1.8, 0.0, 1.0));
}

fn schlick(f0: vec3f, cosT: f32) -> vec3f {
  let u = 1.0 - clamp(cosT, 0.0, 1.0);
  let u2 = u * u;
  return f0 + (vec3f(1.0) - f0) * (u2 * u2 * u);
}

/** The key light's level: the scene's own, or the studio's when that is brighter (a dark scene). */
fn keyLevel(amb: vec3f) -> f32 {
  return max(clamp(hwLuma(amb) * 2.0, 0.0, 1.2), STUDIO_KEY / max(F.exposure, 1e-3));
}

/** The key light on a surface of normal n, from the upper left. */
fn keyLight(n: vec3f, amb: vec3f) -> f32 {
  return (0.35 + 0.65 * max(dot(n, KEY_N), 0.0)) * keyLevel(amb);
}

/**
 * The key's highlight (normalised Blinn-Phong, lobe from roughness, Fresnel at the half vector), per unit key level.
 * A flat face sits outside the lobe; a bevel or shoulder turned toward the key catches a crisp line of it.
 */
fn keySpec(n: vec3f, rough: f32, f0: vec3f) -> vec3f {
  let ndh = dot(n, KEY_H);
  if (ndh <= 0.0) { return vec3f(0.0); }
  let a = max(rough * rough, 0.004);
  let sh = clamp(2.0 / (a * a) - 2.0, 4.0, 512.0);
  if ((1.0 - ndh) * sh > 14.0) { return vec3f(0.0); }
  let d = min((sh + 2.0) * 0.15915494 * pow(ndh, sh), 40.0);
  return schlick(f0, KEY_H.z) * d;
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
  // Meter zones, health and other fixed signals keep their assigned colour.
  if (c.a < 0.5 && ((flags & 16u) != 0u || T.led.a > 1.5)) {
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
  let t = refract(VIEW_IN, n, 1.0 / ior);
  g.tdir = t;
  if (BAKE) {
    g.col = vec3f(0.0);
    return g;
  }
  let steep = clamp(1.0 - n.z, 0.0, 1.0);
  let reach = depthPx * 3.0 * thick;
  let off = t.xy / max(-t.z, 0.3) * reach;
  let spread = 0.018 * clamp(steep * 6.0, 0.0, 1.0);
  // The three wavelengths coincide at normal incidence across the flat
  // centre of a panel. Only a sloped shoulder needs the two extra taps.
  var sharp = sceneAt(px + off);
  // On the shallow dish the wavelength separation is subpixel.
  if (steep > 0.001) {
    let tr = refract(VIEW_IN, n, 1.0 / (ior - spread));
    let tb = refract(VIEW_IN, n, 1.0 / (ior + spread));
    sharp.r = sceneAt(px + tr.xy / max(-tr.z, 0.3) * reach).r;
    sharp.b = sceneAt(px + tb.xy / max(-tb.z, 0.3) * reach).b;
  }
  let frost = pyrAt(px + off, 0.5 + rough * 3.0);
  var through = mix(sharp, frost, clamp(rough * 1.6, 0.0, 1.0));
  // Emissives brighter than the display's white bloom inside the resin; dim areas stay quiet.
  let wide = pyrAt(px + off, 2.5);
  through += max(wide * F.exposure - vec3f(1.0), vec3f(0.0)) / max(F.exposure, 1e-3) * 0.35;
  g.col = through * exp(-sigma * thick);
  return g;
}

/** The encased PCB: copper traces on a grid and pads, in the slab's own coordinates; returns rgb and cover. */
fn pcb(q: vec2f, b: vec2f, scale: f32) -> vec4f {
  // The copper fan runs to a row of vias at either end. Package centres
  // are independent of the nearest trace, keeping ICs and pins continuous.
  let xy = (q + b) / scale;
  // Fan out from a connector to staggered plated vias. Bend each
  // successive track one pitch later to maintain spacing on diagonals.
  // Leave the bezel free for the connectors. The wide case fans
  // out between the rows of controls, clear of the display window.
  let rack = min(b.x, b.y) > 200.0 * scale;
  let run = xy.y + select(31.0, -38.0, rack);
  let bank = floor(run / 143.0);
  let localY = run - bank * 143.0;
  let x = select(xy.x, (b.x - q.x) / scale, fract(bank * 0.618) > 0.68);
  let span = b.x / scale;
  let u = x - (0.67 + 0.48 * fract(bank * 0.618)) * span;
  let turn = (0.32 + 0.26 * fract(0.37 * bank + 0.61)) * span;
  let track = u + (localY - 43.0) * 0.26;
  let end = turn + 56.0 + 0.27 * span;
  let bend = clamp(track, 0.0, 33.0) - clamp(track - turn, 0.0, 32.0)
    - clamp(track - end + 28.0, 0.0, 18.0);
  let lane = localY - 43.0 - bend;
  let offset = clamp(round(lane / 5.5), 0.0, 5.0) * 5.5;
  let dy = lane - offset;
  let via = end + offset * 0.95;
  let hole = length(vec2f(track - via, dy));
  let pad = 1.0 - smoothstep(0.55, 1.95, abs(hole - 2.25));
  let line = (1.0 - smoothstep(0.15, 1.65, abs(dy))) * step(track, via - 2.0) * smoothstep(-170.0, -20.0, u);
  // Allow a full row above the traces for the larger connector packages.
  let header = rack && xy.y < 82.0;
  let packageRow = select(bank, -1.0, header);
  let packageX = (x + packageRow * 113.0) / 173.0;
  let pitch = fract(floor(packageX) * 0.618 + packageRow * 0.35);
  let row = select(localY - 25.0 - pitch * 83.0, xy.y - 39.0 - pitch * 19.0, header);
  // Smaller packages and passives alternate with the wide pin headers.
  let packageScale = select(1.0, mix(1.65, 0.61, smoothstep(0.24, 0.78, abs(pitch - 0.56) * 3.0)), header);
  let local = vec2f((fract(packageX) - 0.5) * 173.0, row) * packageScale;
  let chip = 1.0 - smoothstep(-2.0, 4.0, sdShape(local, vec2f(10.0 + 14.0 * pitch, 8.0), 2.0, 0.0));
  let pin = (1.0 - smoothstep(1.3, 3.8, abs(abs(local.y) - 11.5))) *
    (1.0 - smoothstep(8.0, 12.0, abs(local.x) - 16.0 * pitch)) * (0.69 + 0.31 * cos(local.x * 1.18));
  let solder = (1.0 - smoothstep(1.0, 7.5, length(local - vec2f(34.0, -6.0)))) * smoothstep(0.35, 0.72, pitch);
  let metal = mix(T.trace.rgb * vec3f(0.83, 1.24, 1.38), vec3f(0.96, 0.72, 0.32), pin);
  // Packages sit at mixed depths behind the frosted shell.
  let body = mix(vec3f(0.007, 0.012, 0.016), T.plate.rgb * 2.35, pitch * pitch);
  // The top bus terminates in a bank of pins beside the legend.
  // Tracks soften behind the moulding as they approach its side walls.
  let clearance = select(1.0, smoothstep(0.79, 1.03, x / span), rack && bank == 0.0);
  let foot = smoothstep(35.0, 76.0, (b.y - q.y) / scale);
  let copper = max(line * 0.36, pad * 0.56) * clearance * select(1.0, 0.0, rack && bank < 0.0) * (0.28 + 0.72 * foot);
  return vec4f(mix(metal, body, chip), max(max(copper, solder), max(chip * 0.92, pin * 0.93)));
}

// ---------- kinds ----------

// During a bake these hold the projected refraction direction and
// thickness-dependent transmission of the visible surface. The direct
// pipelines have no consumer for them and the compiler removes the stores.
var<private> opticalOffset: vec2f;
var<private> transmissionWeight: f32;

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
  emitterY: f32,
  scale: f32,
  color: vec4f,
  flags: u32,
  finish: u32,
};

fn dropShadow(sd: f32, depth: f32, strength: f32) -> f32 {
  // sd is measured from the projected silhouette. The part itself masks
  // the shadow in finishSurface, including when the projection is offset.
  return strength * exp(-max(sd, 0.0) / max(depth * 0.9, 1.0));
}

// Recessed hex socket or slotted insert in a countersunk bore. The conical recess, tool cut
// and rim face different directions, so each catches a different probe.
fn fastener(under: vec3f, q: vec2f, p: Prim, amb: vec3f) -> vec3f {
  let r = length(q);
  // Concentric rings on a countersunk head. The cone points inwards
  // while its burnished outer lip points out, reversing the highlight.
  let d = q / max(r, 0.01);
  let insert = T.plate.a > 0.5;
  let slope = 1.55 * smoothstep(2.4, 4.1, r) - 2.3 * smoothstep(4.3, 5.2, r);
  let normal = normalize(vec3f(d * slope, 1.0));
  if (r < 5.1) {
    opticalOffset = -normal.xy * (0.52 - 0.26 * T.metal.a);
    transmissionWeight = 0.0;
  }
  let finish = select(vec3f(0.11, 0.115, 0.12), T.metal.rgb * vec3f(0.96, 0.78, 0.48), insert);
  let env = litMetal(finish, normal, T.metal.a, 1.0, p.px, 12.0 * p.scale, amb, 0.26);
  let studio = litStudioMetal(finish, normal, T.metal.a, 1.0, amb, 0.24);
  let metal = select(env, max(env, studio * 0.62), insert);
  let hex = max(abs(q.x), dot(abs(q), vec2f(0.5, 0.8660254))) - 1.86;
  let bevel = dot(d, vec2f(-0.41, -0.65));
  let seat = mix(0.14, 0.60 + 0.34 * bevel, smoothstep(-0.45, 0.55, hex));
  let rim = (1.0 - smoothstep(0.0, 0.85, abs(r - 4.15))) * (0.58 - 0.42 * bevel);
  let land = (1.0 - smoothstep(0.0, 0.88, abs(r - 2.4))) * (0.26 - 0.20 * bevel);
  let drive = (1.0 - smoothstep(0.28, 0.79, abs(q.x + 0.63 * q.y))) * (1.0 - smoothstep(1.6, 2.6, r));
  let head = metal * (seat + rim + land + select(0.0, 0.16 * drive, insert)) * select(1.2, 1.02, insert)
    + select(vec3f(0.036), finish * vec3f(0.085, 0.058, 0.022), insert) * (rim + land) / max(F.exposure, 1e-3);
  let bore = mix(head, under * 0.56, smoothstep(4.25, 5.20, r));
  return mix(bore, under, smoothstep(5.00, 6.20, r));
}

// One octant in the same 208-unit coordinate system as the semantic
// wheel. Fold into the nearest sector, then evaluate its four cuts, rounded
// corners, light guide and two mounting screws in that local frame.
fn shadeWheel(p: Prim, amb: vec3f) -> Shaded {
  let unit = min(p.b.x, p.b.y) / 104.0;
  let q = p.q / unit;
  let a = abs(q);
  let diagonal = (a.x + a.y) * 0.70710678;
  let card = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), a.x > a.y);
  let axis = sign(q) * select(card, vec2f(0.70710678), diagonal > max(a.x, a.y));
  let right = vec2f(-axis.y, axis.x);
  let v = dot(q, axis);
  let u = dot(q, right);
  let aim = (p.value * 8.0 - 1.0) * 0.78539816;
  let selected = select(0.0, 1.0, p.value > 0.0 && dot(axis, vec2f(sin(aim), -cos(aim))) > 0.99);
  let outer = v - 104.0;
  let hub = v - 38.4;
  let along = v - 67.9 - selected * 0.65;
  let face = abs(along) - 22.3;
  let seam = abs(u) * 0.92387953 - v * 0.38268343 + 4.25;
  let cut = vec2f(face, seam) + vec2f(4.1);
  let d = length(max(cut, vec2f(0.0))) + min(max(cut.x, cut.y), 0.0) - 4.1;
  let side = right * (sign(u) * 0.92387953) - axis * 0.38268343;
  let g = select(side, axis * sign(along), face > seam);
  let lip = 1.0 - smoothstep(0.12, 1.45, abs(d));
  let cavity = 1.0 - smoothstep(-0.2, 0.25, d);
  let shoulder = 1.0 - smoothstep(0.0, 2.6, abs(d + 0.3));
  let n = normalize(vec3f(g * clamp(-d * 1.6, -1.0, 1.0) * shoulder + axis * smoothstep(-2.0, 0.0, outer), 1.0));
  let edge = (1.0 - smoothstep(0.15, 0.78, abs(d + 0.97)));
  let frameBase = T.plate.rgb * (1.85 - dot(q, vec2f(0.002, 0.006)));
  var col = litDielectric(frameBase, n, 0.45, 1.0, p.px, 14.0 * unit, amb);
  let sceneSoft = pyrAt(p.px, 2.25);
  let diffuse = sceneSoft / (1.0 + 1.5 * hwLuma(sceneSoft) * F.exposure);
  if (TRANSLUCENT && T.plate.a > 0.5) {
    let thickness = mix(T.optics.w, T.optics.z, cavity * (1.0 - shoulder));
    let resin = glass(p.px, n, T.optics.x, thickness, 4.0 * unit, 0.45, T.sigma.rgb);
    let field = mix(diffuse, resin.col, 0.35 + 0.65 * shoulder);
    col = mix(col * 0.52, field, 0.20 + 0.15 * cavity) + T.plate.rgb * 0.16;
  } else {
    // The smoked inserts stay dark under the white ceramic frame too.
    let smoke = mix(col, vec3f(0.019), T.capSigma.a);
    col = mix(col, mix(smoke, diffuse, 0.14), cavity);
  }
  let rimReflected = max(amb * 0.55, envSpec(p.px, n, 0.24, unit * 16.0, amb));
  col *= (1.0 - 0.91 * lip) * (1.0 - 0.46 * cavity);
  col += rimReflected * (edge * 0.065 + 0.05 * shoulder + 0.28 * smoothstep(-1.2, -0.4, outer));
  let metal = select(vec3f(0.08), T.metal.rgb, T.plate.a > 0.5);
  let boss = vec2f(abs(u) - 35.0, v - 97.0);
  if (dot(boss, boss) < 7.0) {
    let r = length(boss);
    let screwN = normalize(vec3f(right * sign(u) * boss.x + axis * boss.y, 0.8));
    let screw = litMetal(metal, screwN, T.metal.a, 1.0, p.px, unit * 8.0, amb, 0.52);
    col = mix(col, screw * smoothstep(0.41, 1.0, r), 1.0 - smoothstep(1.2, 2.25, r));
  }
  // The lens never disappears when its current goes to zero.
  let slot = length(vec2f(max(abs(u) - 26.0, 0.0), v - 97.0)) - 1.65;
  let led = ledColor(vec4f(0.0), 0u, p.px) * selected;
  let lens = col * 0.26 + vec3f(0.004) + led * (0.44 + 0.94 * exp(-abs(v - 97.0)));
  col = mix(col + rimReflected * 0.20 * (1.0 - smoothstep(0.1, 0.6, abs(slot - 0.3))), lens, coverage(slot * unit));
  // Light concentrated along the normal of each polished return. The
  // unlit centre is separated from the wall by the depth of the socket.
  let tangent = select(along, u, face > seam);
  let pool = exp(-tangent * tangent / 124.0);
  let spill = exp(-abs(d + 1.3) * 0.32) * (0.007 + 0.065 * pool);
  col += led * (0.19 * exp(-max(0.0, slot) * 0.39) + cavity * (0.009 + spill + (0.05 + 0.18 * pool) * edge));
  // A dark glass window with its own bright inner chamfer, even in porcelain.
  let bevel = 1.0 - smoothstep(0.0, 1.9, abs(hub));
  let bezel = normalize(vec3f(-axis * bevel, 1.0));
  let stripe = 1.0 - smoothstep(-1.0, 0.55, q.x + q.y * 0.87 + 3.8);
  let reflected = pyrAt(p.px + vec2f(-24.0, -32.0) * unit, 3.1);
  let well = vec3f(0.009) + min(diffuse * 0.11, vec3f(0.024))
    + stripe * min(amb * 0.05 + reflected * 0.035, vec3f(0.029));
  let returnLip = 1.0 - smoothstep(0.0, 1.4, abs(hub - 3.2));
  col *= 1.0 - 0.81 * (1.0 - smoothstep(0.0, 1.4, abs(hub - 1.8)));
  col = mix(col, well, coverage(hub * unit));
  col += envSpec(p.px, bezel, 0.22, unit * 18.0, amb) * (bevel * 0.34 + returnLip * 0.13);
  return Shaded(col, coverage(outer * unit), vec3f(0.0), dropShadow(outer * unit, p.depth, 0.48));
}

// Fillet the intersection of the source and power banks with the centre
// stack. One continuous cut gives the step, its specular lip and its shadow
// the same profile, including the four concave corners.
fn wingedPanel(q: vec2f, b: vec2f, r: f32) -> f32 {
  let spine = sdShape(q, b * vec2f(0.67, 1.0), r, 0.0);
  let arms = sdShape(q + vec2f(0.0, b.y * 0.37), b * vec2f(1.0, 0.49), r, 0.0);
  let k = max(r * 1.6, 1.0);
  let h = max(k - abs(spine - arms), 0.0);
  return min(spine, arms) - h * h / (4.0 * k);
}

fn shadePanel(p: Prim, amb: vec3f) -> Shaded {
  if (!BAKE && (p.flags & 1024u) != 0u) { return shadeWheel(p, amb); }
  var o: Shaded;
  // A spun ring with a curved section. The dial face and its moving
  // needle stay in the DOM, visible through the centre.
  if (!BAKE && (p.flags & 32u) != 0u) {
    let outer = min(p.b.x, p.b.y);
    let r = length(p.q);
    let halfBand = max(1.0, outer * 0.04);
    let d = r - (outer - halfBand);
    let u = clamp(d / halfBand, -0.99, 0.99);
    let normal = vec3f(p.q * u / max(r, 0.001), sqrt(1.0 - u * u));
    // A narrow polished lip, satin centre, and dark retaining ring.
    let alloy = select(T.metal.rgb, vec3f(0.58, 0.6, 0.62), T.cheek.r > T.cheek.g * 1.5);
    let sweep = 0.53 - 0.27 * p.q.y / outer - 0.16 * p.q.x / outer;
    let gloss = 0.12 + 0.18 * sweep + 0.45 * exp(-pow(abs(u - 0.64) * 8.0, 2.0));
    let metal = litMetal(alloy, normal, T.metal.a, 1.0, p.px, outer * 0.5, amb, gloss)
      * sweep * (1.0 - 0.86 * smoothstep(0.68, 1.0, abs(u)));
    let sdRing = abs(d) - halfBand;
    return Shaded(metal, coverage(sdRing), vec3f(0.0), dropShadow(sdRing, halfBand, 0.45));
  }
  let wings = (p.flags & 4096u) != 0u;
  var sd = sdShape(p.q, p.b, p.r, p.ch);
  if (wings) { sd = wingedPanel(p.q, p.b, p.r); }
  if (sd >= 0.5) {
    let shadowQ = p.q - vec2f(0.0, p.depth * 0.5);
    var shadow = sdShape(shadowQ, p.b, p.r, p.ch);
    if (wings) { shadow = wingedPanel(shadowQ, p.b, p.r); }
    return Shaded(vec3f(0.0), 0.0, vec3f(0.0), dropShadow(shadow, p.depth, 0.45));
  }
  let bw = max(p.depth * 0.6, 2.0 * p.scale);
  var n = vec3f(0.0, 0.0, 1.0);
  if (sd > -bw) {
    var normal = sdGrad(p.q, p.b, p.r, p.ch);
    if (wings) {
      normal = vec2f(wingedPanel(p.q + vec2f(1.0, 0.0), p.b, p.r),
        wingedPanel(p.q + vec2f(0.0, 1.0), p.b, p.r)) - vec2f(sd);
    }
    n = bevelNormal(normal, sd, bw, 2.6);
  }
  opticalOffset = -n.xy * (0.32 - 0.18 * T.optics.y);
  let reach = p.depth + 18.0 * p.scale;
  let rails = (p.flags & 128u) != 0u && min(p.b.x, p.b.y) > 135.0 * p.scale;
  let sideDist = (p.b.x - abs(p.q.x)) / p.scale;
  let railWidth = select(0.0, min(28.0, p.b.x / p.scale * 0.11), rails);
  let wallW = max(p.depth * 1.8, 6.0 * p.scale);
  let wall = 1.0 - smoothstep(0.0, wallW, -sd);
  var col = vec3f(0.0);
  if (TRANSLUCENT && T.plate.a > 0.5) {
    // Brass standoffs at the four corners, encased: the resin there is a boss twice as thick.
    let inset = select(max(p.r, p.ch * 0.7) + 9.0 * p.scale, 14.5 * p.scale, rails);
    let mounts = p.b - vec2f(inset + railWidth * p.scale, inset);
    var cq = abs(p.q) - mounts;
    // Top corner inserts are tucked inboard of the cheek.
    if (rails) { cq.x -= 3.0 * p.scale; }
    // Long housings also have a centre support on each uninterrupted run.
    if (mounts.x > 200.0 * p.scale && abs(p.q.x) < mounts.x * 0.5) { cq.x = p.q.x; cq.y += select(0.0, 22.0 * p.scale, rails); }
    if (mounts.y > 170.0 * p.scale && abs(p.q.y) < mounts.y * 0.5 && abs(p.q.x) > mounts.x * 0.5) {
      cq.y = p.q.y;
      if (rails) {
        cq.x = (railWidth * 0.63 - sideDist) * p.scale;
        cq.y += 2.0 * p.scale;
      }
    }
    if (rails && p.q.y < 0.0 && p.q.x > 0.4 * p.b.x && p.q.x < 0.7 * p.b.x) {
      cq = p.q - vec2f(0.53 * p.b.x, -p.b.y + 27.0 * p.scale);
    }
    // Offset the foot of the centre brace to clear the edge connector.
    if (rails && p.q.y > 0.5 * p.b.y && abs(p.q.x) < mounts.x * 0.5) {
      cq = p.q - vec2f(-0.25 * p.b.x, p.b.y - 19.0 * p.scale);
    }
    let cqLen = length(cq);
    let cqDist = cqLen / p.scale;
    let boss = select(1.0 - smoothstep(4.5 * p.scale, 7.5 * p.scale, cqLen), 0.0, (p.flags & 2048u) != 0u);
    let post = boss * (1.0 - smoothstep(2.4 * p.scale, 3.2 * p.scale, cqLen));
    let thick = mix(T.optics.z, T.optics.w, wall) + boss * T.optics.w;
    // The board blocks the direct view through the flat back. Only the
    // exposed perimeter needs wavelength-dependent sharp scene samples.
    var gl = Glass(vec3f(0.0), VIEW_IN);
    if (wall > 0.0) { gl = glass(p.px, n, T.optics.x, thick, p.depth, T.optics.y, T.sigma.rgb); }
    // The back of the housing is frosted. The clear lip still bends sharp scene
    // highlights. Limit the diffuse transmission behind the board and legends.
    var through = vec3f(0.0);
    if (!BAKE) {
      let blurred = pyrAt(p.px + gl.tdir.xy * p.depth, 2.7) * exp(-T.sigma.rgb * thick);
      let diffuse = mix(blurred, gl.col, 0.13 * wall);
      let smoked = diffuse * 0.21 / (1.0 + 2.4 * hwLuma(diffuse) * F.exposure);
      through = mix(smoked, gl.col * 0.53, wall);
    }
    opticalOffset = gl.tdir.xy * thick;
    transmissionWeight = mix(0.32, 0.87, wall) * (1.0 - post);
    // The PCB lies behind the outer surface: seen at a refracted parallax, lit by what comes through.
    let par = gl.tdir.xy / max(-gl.tdir.z, 0.3) * p.depth * 0.5;
    var board: vec4f;
    if (rails && p.b.x > ${BOARD_ASPECT} * p.b.y && F.caseHeight > 0.0) {
      let uv = (p.q + par + p.b) / (2.0 * p.b);
      let boardLod = select(0.0, 1.0, p.b.x <= 700.0);
      let parts = textureSampleLevel(boardMap, lin, uv, boardLod);
      let mat = parts.rgb / max(parts.a, 0.001);
      let copper = T.trace.rgb * vec3f(0.76, 1.30, 1.56);
      board = vec4f(vec3f(0.004, 0.009, 0.011) + copper * mat.r +
        vec3f(0.86, 0.90, 0.82) * mat.g + T.plate.rgb * 1.65 * mat.b, parts.a);
    } else {
      board = pcb(p.q + par, p.b, p.scale);
    }
    let lightIn = hwLuma(through) * 0.8 + hwLuma(amb) * 0.45 + keyLevel(amb) * 0.26
      + select(0.0, 0.072 / max(F.exposure, 1e-3), rails);
    // The solder mask and components occlude the street and a portion of
    // the diffuse backing. Keep the outer return above both layers.
    let cover = board.a * T.sigma.a * select(0.52, 0.92, rails) * (1.0 - wall);
    // Over a dark backdrop the resin still glows its own colour with the studio light it scatters back (deeper where
    // the wall is thick); over a bright one the light through it is the brighter and wins.
    let body = mix(T.plate.rgb, T.cheek.rgb, wall * 0.55) * (amb * 0.55 + vec3f(keyLight(n, amb))) * RESIN_SCATTER;
    let sunlight = smoothstep(STUDIO_AMB, 0.34, hwLuma(amb) * F.exposure);
    // The dark solder mask sits below the clear moulding. The thick,
    // polished wall returns a second highlight along its inner lip.
    let mask = smoothstep(0.0, 0.66, wall);
    let lip = 1.0 - smoothstep(0.0, 1.35, abs((-sd - wallW * 0.77) / p.scale));
    transmissionWeight *= 1.0 - cover;
    through = mix(through, board.rgb * lightIn * (1.0 - wall * 0.5), cover);
    let occlusion = select(0.0, 0.64 * cover, rails);
    through += body * mix(1.0, 0.14, sunlight) * (1.0 - post) * (1.0 - occlusion);
    through += body * (0.95 * mask + 0.62 * lip) * (1.0 - post);
    // The inner moulding is a clear return, with a seam at the plate
    // joint and a rounded second shoulder behind the removable side rail.
    if (rails) {
      let edge = (p.b.y - abs(p.q.y)) / p.scale;
      let lift = clamp(0.5 - p.q.y / (2.0 * p.b.y), 0.0, 1.0);
      let reflection = clamp(0.47 - p.q.x / (2.0 * p.b.x) - p.q.y / (2.0 * p.b.y), 0.0, 1.0);
      let glaze = vec3f(0.022, 0.044, 0.043) * keyLevel(amb);
      if (sideDist >= railWidth + 38.0 && edge >= 85.0) {
        // Interior fast path: all perimeter rail/flange/rib/boss/pin terms vanish identically here.
        through += vec3f(0.025, 0.046, 0.047) * lift * lift * (1.25 - 0.25 * p.q.x / p.b.x) / max(F.exposure, 1e-3);
        through *= 0.36 + 0.10 * sunlight;
        through += glaze * (1.17 * reflection * reflection);
        through *= 1.0 - 0.16 * smoothstep(0.1, 0.9, p.q.y / p.b.y);
        through += T.plate.rgb * (0.008 + 0.056 * lift * lift) / max(F.exposure, 1e-3);
        through *= 1.0 + (hash21(floor(p.q)) - 0.5) * 0.09;
      } else {
      // Light travels further along the top flange. Moulded ribs break
      // up the return at each joint, with the brass boss at the middle.
      let top = (p.b.y + p.q.y) / p.scale;
      let inSide = sideDist < railWidth + 38.0;
      let inTop = top < 85.0;
      var seam = 38.0;
      var bevel = 0.0;
      var inside = 0.0;
      var flank = 0.0;
      if (inSide) {
        seam = abs(sideDist - railWidth);
        bevel = 1.0 - smoothstep(0.0, 4.5, seam);
        inside = 1.0 - smoothstep(railWidth, railWidth + 15.0, sideDist);
        flank = 1.0 - smoothstep(railWidth, railWidth + 36.0, sideDist);
      }
      let arch = select(0.0, 1.0 - smoothstep(1.5, 8.0, abs(edge - 16.0)), edge < 24.0);
      through += body * (inside * (0.42 + 0.92 * lift) + arch * lift + bevel * 0.46);
      if (inSide) {
        through *= 0.47 + 0.53 * smoothstep(0.4, 2.0, seam);
      }
      var rib = 0.0;
      var shoulder = 0.0;
      var underLip = 0.0;
      var broad = 0.0;
      var roll = 0.0;
      if (inTop) {
        // Seven supports under the continuous rolled edge. The second
        // brace on the right is offset. Space the supports with the case,
        // but keep the thickness of each rib constant as the case widens.
        let u = abs(p.q.x) / p.b.x;
        let bracket = select(0.527, 0.552, p.q.x > 0.0);
        let station = select(select(0.0, 0.32, u > 0.16),
          select(bracket, 0.889, u > (bracket + 0.889) * 0.5), u > (0.32 + bracket) * 0.5);
        rib = (u - station) * p.b.x / p.scale;
        let deepPost = select(0.0, 1.0 - smoothstep(2.0, 5.0, abs(rib)), station <= 0.32);
        shoulder = 1.0 - smoothstep(13.0 + 11.0 * deepPost, 18.0 + 14.0 * deepPost, top);
        underLip = smoothstep(5.5, 8.5, top);
        broad = 1.0 - smoothstep(0.0, 84.0, top);
        roll = 1.0 - smoothstep(0.1, 1.8, abs(top - 8.5));
      }
      if (shoulder > 0.0 || inside > 0.0) {
        let side = p.q.y / p.b.y * 1.66;
        let joint = select(rib, (side - round(side)) * p.b.y / (1.66 * p.scale), inside > 0.0);
        let cut = 1.0 - smoothstep(1.2, 4.2, abs(joint));
        let ridge = 1.0 - smoothstep(0.0, 2.2, abs(joint + 3.6));
        let profile = max(shoulder * underLip, inside);
        through *= 1.0 - cut * profile * 0.28;
        through += body * profile * (0.58 * ridge + 1.25 * shoulder * (1.0 - cut * 0.5)) * (1.0 - boss);
      }
      through += body * (0.34 * broad + 0.47 * flank) * (1.0 - boss);
      through += vec3f(0.025, 0.046, 0.047) * lift * lift * (1.25 - 0.25 * p.q.x / p.b.x) / max(F.exposure, 1e-3);
      // A second layer of smoke over the board. The moulded return is
      // clear at its joint so the line of reflected sky stays visible.
      through *= mix(0.36 + 0.10 * sunlight, 0.64, inside) + 0.24 * bevel + 0.42 * roll;
      // Long soft reflection on the cover, with a second return from the
      // inner face. The two surfaces meet at a narrow dark gasket.
      var sideGlaze = 0.0;
      var seal = 0.0;
      var inner = 0.0;
      if (inSide) {
        let line = 1.0 - smoothstep(0.0, 1.85, abs(sideDist - 14.5));
        let flange = 1.0 - smoothstep(0.25, 1.75, abs(seam - 2.4));
        seal = 1.0 - smoothstep(0.0, 1.35, abs(sideDist - 1.9));
        let outerRim = 1.0 - smoothstep(0.0, 2.2, abs(sideDist - 4.4));
        sideGlaze = inside * (0.80 + 1.45 * line + 1.40 * outerRim) + 2.35 * flange;
        inner = 1.0 - smoothstep(0.4, 5.2, abs(sideDist - railWidth * 0.76));
      }
      through += glaze * (0.78 * reflection * reflection + 4.0 * roll + sideGlaze);
      // The outer side wall has a long light path below the top flange.
      // It darkens towards the foot, leaving a clear lip on the inside.
      if (inSide) {
        through *= (1.0 - 0.24 * seal) * (1.0 - inside * (0.14 + 0.28 * (1.0 - lift)));
      }
      if (inTop) {
        through *= 1.0 - 0.20 * shoulder * (1.0 - inside);
        // The rolled lip meets an undercut at the front of the lid.
        let undercut = 1.0 - smoothstep(1.6, 5.8, abs(top - 3.0));
        through *= 1.0 - 0.36 * undercut;
        through += glaze * 4.2 * roll * (0.45 + 0.55 * reflection);
      }
      through += glaze * 0.39 * reflection * reflection * (1.0 - shoulder);
      // The inner shelf below the lid sits in the shadow of its flange.
      if (inTop && top > 24.0) {
        let shelf = smoothstep(24.0, 38.0, top) * (1.0 - smoothstep(62.0, 85.0, top));
        through *= 1.0 - 0.22 * shelf * (1.0 - flank) * (1.0 - cover);
      }
      through *= 1.0 - 0.16 * smoothstep(0.1, 0.9, p.q.y / p.b.y) * (1.0 - flank);
      // Subsurface scatter is strongest over the clear top rail. The
      // solder mask is visible through the centre, even over a dark road.
      through += T.plate.rgb * (0.008 + 0.056 * lift * lift + 0.24 * broad * smoothstep(20.0, 0.0, top)) / max(F.exposure, 1e-3);
      // Thicker, darker resin at the outside of the rail, a brighter
      // shoulder at the inner edge, and a separate lens around each boss.
      let barrel = select(0.0, 1.0 - smoothstep(0.0, 8.0, abs(cqDist - 8.5)), cqDist < 16.5);
      if (inSide) {
        through *= 1.0 - 0.34 * (1.0 - smoothstep(3.5, 11.5, sideDist));
      }
      through += body * (0.56 * inner + 0.52 * barrel);
      if (cqDist < 14.5) {
        through *= 1.0 - 0.24 * (1.0 - smoothstep(0.0, 3.5, abs(cqDist - 11.0)));
      }
      through *= 1.0 + (hash21(floor(p.q)) - 0.5) * 0.09;
      let edgeY = edge - select(44.0, 40.0, p.q.y < 0.0);
      if (inSide && abs(edgeY) < 12.0) {
        let socket = vec2f((sideDist - railWidth * 0.54) * 0.42, edgeY);
        let brace = 1.0 - smoothstep(4.0, 11.0, length(socket));
        through *= 1.0 - 0.50 * brace;
      }
      // Cross-pins sit in sockets in the clear side cheeks. The shank
      // is visible from both sides of the central screw mount.
      if (inSide) {
        let t = p.q.y / p.b.y;
        let pinY = min(abs(t + 0.05), min(abs(t + 0.6), min(abs(t - 0.31), abs(t - 0.46)))) * p.b.y / p.scale;
        let dx = sideDist - railWidth;
        let housing = length(vec2f(dx * 0.51, pinY));
        let pocket = 1.0 - smoothstep(3.0, 11.0, housing);
        let stud = (1.0 - smoothstep(2.0, 5.0, pinY)) * (1.0 - smoothstep(6.0, 19.0, abs(dx - 7.0)));
        through *= 1.0 - 0.57 * pocket;
        through += body * (0.45 * stud + 0.19 * smoothstep(8.0, 16.0, dx) * (1.0 - smoothstep(17.0, 36.0, dx)));
      }
      // Fresnel return from the inside of the bottom and side flanges.
      var sideReturn = 0.0;
      if (inSide) {
        let vertical = 1.0 - smoothstep(0.0, 1.7, abs(sideDist - railWidth));
        let innerSeamGlow = 1.0 - smoothstep(0.0, 2.2, abs(sideDist - (railWidth - 3.0)));
        sideReturn = vertical * 0.92 + innerSeamGlow * 0.38 + inside * 0.32;
      }
      let rimEnd = select(0.0, 1.0 - smoothstep(1.0, 6.0, abs(edge - 11.0)), edge < 18.0);
      through += T.plate.rgb * (sideReturn + rimEnd * 0.08) * (0.45 + 0.55 * (1.0 - lift));
      // Clear moulding turns under the plate and terminates at the
      // end cap. A stepped recess around the pin catches the sky.
      let terrace = select(1.0, mix(1.0, smoothstep(1.3, 4.4, abs(rib)), underLip), inTop);
      if (edge < 32.0) {
        let transmission = (1.0 - inside) * (1.0 - boss) / max(F.exposure, 1e-3);
        let crown = 0.56 + 0.84 * smoothstep(4.5, 11.5, top);
        let tint = T.plate.rgb + vec3f(0.025, 0.036, 0.038);
        let sky = tint * (0.98 * crown + 0.74 * roll) * (0.48 + 0.52 * terrace);
        let base = (T.plate.rgb * 0.215 + vec3f(0.010)) * (0.64 + 0.36 * terrace);
        through += max(vec3f(0.0), mix(base, sky, lift) * transmission - through)
          * (1.0 - smoothstep(19.0, 32.0, edge));
        if (top < 8.0) {
          let crownLight = (1.0 - smoothstep(0.3, 3.4, abs(top - 4.2))) * (0.55 + 0.45 * reflection * reflection)
            * (1.0 + 0.55 * smoothstep(0.4, 1.0, -p.q.x / p.b.x));
          through += vec3f(0.14, 0.20, 0.19) * crownLight / max(F.exposure, 1e-3);
        }
      }
      through += vec3f(0.012, 0.019, 0.018) * broad * reflection / max(F.exposure, 1e-3);
      if (inTop) {
        through *= 1.0 - 0.18 * (1.0 - terrace) * shoulder * (1.0 - inside);
      }
      if (inSide) {
        through += T.plate.rgb * (0.14 * (0.4 + 0.6 * lift) * inside + 0.085 * inner);
      }
      if (edge < 22.0) {
        let corner = 1.0 - smoothstep(14.0, 21.0, edge);
        let slide = abs(sideDist - railWidth * 0.41);
        let cutout = max(slide - 6.5, abs(edge - 15.0) - 5.75);
        let ledge = 1.0 - smoothstep(0.0, 1.4, abs(cutout));
        through *= 1.0 - (0.40 - 0.34 * lift) * corner * (1.0 - inside);
        through += T.plate.rgb * (0.10 * ledge + 0.14 * inside * corner);
        let notch = smoothstep(8.0, 9.5, edge) * (1.0 - smoothstep(17.0, 18.0, edge));
        let recessEdge = 1.0 - smoothstep(0.5, 1.6, abs(cutout));
        through *= 1.0 - 0.24 * recessEdge * notch;
      }
      if (inSide) {
        let rebate = 1.0 - smoothstep(0.0, 1.6, abs(sideDist - railWidth - 1.8));
        through *= 1.0 - 0.42 * rebate;
      }
      if (abs(edgeY - 32.0) < 9.0 && abs(p.q.x) > 0.73 * p.b.x) {
        let connector = smoothstep(0.73, 1.0, abs(p.q.x) / p.b.x);
        let finger = smoothstep(0.28, 0.89, cos(sideDist * 1.6));
        let comb = (1.0 - smoothstep(0.0, 9.0, abs(edgeY - 32.0))) * finger;
        through += T.metal.rgb * connector * comb * 0.022;
      }
      // The brass pins enter from the outside at the ends of the rail.
      if (sideDist < railWidth + 17.0 && edge < 56.0) {
        let pin = abs(edgeY);
        let span = smoothstep(12.5, 15.0, sideDist) * (1.0 - smoothstep(railWidth, railWidth + 9.0, sideDist));
        let sleeve = 1.0 - smoothstep(2.4, 5.5, abs(sideDist - 21.0));
        let brass = T.metal.rgb * keyLevel(amb) * (0.11 + 0.25 * exp(-pin * pin * 0.28)) * (0.69 + 0.74 * sleeve)
          + (T.plate.rgb + vec3f(0.057)) * (0.28 + lift * 0.75) / max(F.exposure, 1e-3);
        through = mix(through, brass, (1.0 - smoothstep(2.5, 6.0, pin)) * span * (1.0 - 0.31 * lift));
        let bed = 1.0 - smoothstep(0.0, 1.48, abs(pin - 7.0));
        through *= 1.0 - 0.58 * bed * span;
        let collar = 1.0 - smoothstep(0.0, 1.3, abs(sideDist - railWidth * 0.62));
        through += glaze * (0.74 * bed + 1.8 * collar) * span * (1.0 - smoothstep(8.0, 11.0, pin));
      }
      }
    }
    // The brass inserts sit recessed inside molded acrylic bosses; panel screws sit
    // slightly deeper behind the translucent cover than exposed rail screws.
    through += illumination(p.px) * 0.22 * (1.0 - 0.78 * wall) * (1.0 - boss);
    if (boss > 0.0) {
      let recess = select(0.76, select(0.62, 0.80, abs(p.q.x) < mounts.x * 0.5 && p.q.y < 0.0), rails);
      through = mix(through, fastener(through, cq / (p.scale * select(1.0, 0.88, rails)), p, amb), recess);
    }
    // Light pipes along the inside edge. Their source tracks the build's
    // brightness and mode, including complete extinction when switched off.
    if (T.led.a > 0.5) {
      let extent = max(p.b / p.scale, vec2f(1.0));
      let sizeGate = smoothstep(40.0, 94.0, min(extent.x, extent.y));
      if (sizeGate > 0.0) {
        let rim = max(0.0, -sd / p.scale);
        let pipe = exp(-abs(rim - 6.0) * 0.45) + 0.18 * exp(-rim * 0.046);
        let taper = max(0.0, 1.0 - abs(p.q.x) / p.b.x);
        let lamp = ledColor(vec4f(0.0), 0u, p.px);
        let pipeDye = select(vec3f(1.0), T.plate.rgb, rails);
        through += lamp * pipeDye * pipe * taper * sizeGate * 0.038;
      }
    }
    let fr = schlick(vec3f(0.04), n.z);
    col = through * (vec3f(1.0) - fr) + envSpec(p.px, n, T.optics.y, reach, amb) * fr
      + keySpec(n, T.optics.y, vec3f(0.04)) * keyLevel(amb);
  } else {
    // Opaque: plate face, the side cheek a rim band (walnut grain, titanium, glaze), bevel catching the probes.
    let cheekW = max(railWidth * p.scale, select(0.0, max(p.depth * 1.4, 9.0 * p.scale), p.depth > p.scale));
    // Side cheeks run along the left and right edges only. Top and bottom are machined plate.
    let cheek = select(1.0 - smoothstep(cheekW - 1.0, cheekW, p.b.x - abs(p.q.x)), 0.0, (p.flags & 2048u) != 0u);
    let milling = hash21(floor(p.q)) - 0.5;
    let uv = p.q / p.b;
    let slope = dot(uv, vec2f(0.17, 0.23));
    let graphite = T.plate.b > T.plate.r && T.plate.g < 0.05;
    let base = T.plate.rgb * (1.0 - slope + milling * 0.066);
    col = litDielectric(base, n, T.optics.y, 1.0, p.px, reach, amb);
    if (graphite) {
      // A broad softbox picks out the warm brushed face. The outer
      // roll reflects a much narrower strip along the top.
      let top = (p.q.y + p.b.y) / p.scale;
      let strip = 1.0 - smoothstep(0.1, 2.85, abs(top - 4.2));
      let fall = clamp(0.5 - 0.38 * uv.x - 0.36 * uv.y, 0.0, 1.0);
      // Exposed flush plates receive cool skylight along the lower
      // edge. Recessed plates stay in the shadow of their side cheeks.
      let flush = (p.flags & 2048u) != 0u && p.depth <= 3.1 * p.scale;
      let sky = select(vec3f(0.0), vec3f(0.006, 0.0074, 0.0082) * (1.0 - 0.8 * fall), flush);
      col *= select(vec3f(1.06, 1.025, 0.96), vec3f(0.98, 1.0, 1.0), flush) * (1.0 - 0.20 * (1.0 - fall));
      col += sky / max(F.exposure, 1e-3);
      col += vec3f(0.0006 + select(0.0, 0.005, rails) + 0.006 * fall + select(0.012, 0.052, rails || p.depth > 4.0 * p.scale) * strip * fall) / max(F.exposure, 1e-3);
    }
    if (cheek > 0.0) {
      let u = sideDist / max(cheekW / p.scale, 1.0);
      let edge = min(u, 1.0 - u);
      let railN = normalize(vec3f(sign(p.q.x) * (0.5 - u) * 1.6, n.y, 1.0));
      // Long fibres follow the cut. Shorter pores drift with the grain
      // instead of repeating in rectangular blocks along both cheeks.
      let xy = p.q / p.scale;
      let cut = xy.x + 1.25 * sin(xy.y * 0.04 + xy.x * 0.17) + 2.1 * sin(xy.y * 0.023);
      let pore = hash21(floor(vec2f(2.0 * cut, xy.y * 0.21)));
      let fibre = 0.79 + 0.12 * sin(cut * 2.0) + 0.27 * (pore - 0.5) + 0.09 * milling;
      let wood = T.cheek.r > T.cheek.g * 1.5;
      let knot = sin(0.156 * cut + 1.07 * sin(xy.y * 0.037));
      let stain = select(1.0, fibre * (1.62 - uv.y * 0.28 + 0.18 * knot), wood);
      let finish = litDielectric(T.cheek.rgb * stain, railN, 0.43, 1.0, p.px, reach, amb);
      let roll = smoothstep(0.0, 0.18, edge);
      let end = (p.b.y - abs(p.q.y)) / p.scale;
      let spec = exp(-abs(end - 7.0) * 0.37) * max(-uv.y, 0.0);
      let rail = finish * (0.13 + 0.99 * roll) + vec3f(spec * 0.23 * roll);
      col = mix(col, rail, cheek);
    }
    // Glaze: a clear coat over the ceramic.
    if (T.capSigma.a > 0.0) {
      col += envSpec(p.px, n, 0.05, reach, amb) * schlick(vec3f(0.04), n.z) * T.capSigma.a;
    }
  }
  if ((p.flags & 64u) != 0u) {
    let cq = (abs(p.q) - p.b) / p.scale + vec2f(10.0);
    if (max(abs(cq.x), abs(cq.y)) < 7.0) { col = fastener(col, cq, p, amb); }
  }
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  if (sd > -0.5) {
    let shadowQ = p.q - vec2f(0.0, p.depth * 0.5);
    var shadow = sdShape(shadowQ, p.b, p.r, p.ch);
    if (wings) { shadow = wingedPanel(shadowQ, p.b, p.r); }
    o.shade = dropShadow(shadow, p.depth, 0.45);
  } else {
    o.shade = 0.0;
  }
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
    // The socket has a flat, roughened floor. The street diffuses
    // through the resin instead of remaining in focus between caps.
    if (BAKE) {
      floorCol = T.plate.rgb * 0.59;
    } else {
      let transmission = pyrAt(p.px, 2.6) * exp(-T.sigma.rgb * T.optics.w);
      floorCol = T.plate.rgb * 0.59 + transmission * 0.24 / (1.0 + hwLuma(transmission) * F.exposure);
    }
  }
  var col = litDielectric(floorCol, n, 0.5, ao, p.px, p.depth + 8.0 * p.scale, amb);
  // The LED sits at the socket's south edge: tight bounce off the walls, strongest close to it.
  if (lit > 0.0) {
    let south = (p.b.y - p.q.y) / max(p.b.y * 2.0, 1.0);
    let bounce = exp(-south * 4.0) * (1.0 - t * 0.4) * T.led2.a * 2.5;
    col += ledColor(p.color, p.flags, p.px) * lit * bounce;
  }
  return col;
}

// The top of the clear console catches a broad reflection from the sky.
// Its falloff spans the bank rather than starting over on every switch.
fn coverLight(y: f32) -> f32 {
  let height = (y - F.caseTop) / max(F.caseHeight, 1.0);
  return select(1.0, 1.09 - 0.52 * smoothstep(0.12, 0.79, height), F.caseHeight > 0.0);
}

fn shadeCavity(p: Prim, amb: vec3f) -> Shaded {
  transmissionWeight = 0.086 * T.plate.a;
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  if (TRANSLUCENT && (p.flags & 2048u) != 0u) {
    // A shallow socket has a frosted floor. Put the frost over the
    // traces but below the switches, where it cannot veil their lamps.
    let edge = 1.0 - smoothstep(0.8, 1.55, -sd / p.scale);
    let tilt = 0.5 - 0.25 * (p.q.x / p.b.x + p.q.y / p.b.y);
    let resin = T.plate.rgb * (0.105 + 0.095 * tilt + 0.24 * edge) * vec3f(0.95, 1.05, 1.12) + vec3f(0.010 + 0.012 * tilt + 0.036 * edge);
    return Shaded(resin / max(F.exposure, 1e-3) + illumination(p.px) * 0.07, coverage(sd) * (0.46 + 0.38 * edge), vec3f(0.0), 0.0);
  }
  let wallW = max(p.depth * 0.8, 2.0 * p.scale);
  var col: vec3f;
  if (BAKE && -sd >= wallW && p.led <= 0.0) {
    // Exact closed-form flat socket floor (n = (0,0,1), ao = 0.62, rough = 0.5 -> sh = 30).
    let floorCol = select(T.plate.rgb * 0.5, T.plate.rgb * 0.59, TRANSLUCENT && T.plate.a > 0.5);
    let kl = keyLevel(amb);
    let diff = floorCol * (amb * 0.55 + vec3f((0.35 + 0.65 * KEY_N.z) * kl)) * 0.62;
    let flatSpec = schlick(vec3f(0.04), KEY_H.z) * (32.0 * 0.15915494 * pow(KEY_H.z, 30.0));
    col = diff * 0.96 + (amb * (0.3 * 0.04 * 0.7) + flatSpec * kl) * 0.62;
  } else {
    let g = sdGrad(p.q, p.b, p.r, p.ch);
    col = shadeSocket(p, sd, g, amb, p.led);
    // The lip catches the light the edge faces.
    let lip = 1.0 - smoothstep(0.0, 1.5 * p.scale, -sd);
    if (lip > 0.0) { col += envSpec(p.px, normalize(vec3f(g * 1.5, 1.0)), 0.2, p.depth + 12.0 * p.scale, amb) * 0.08 * lip; }
  }
  var transmission = 0.0;
  if ((p.flags & 64u) != 0u && min(p.b.x, p.b.y) > 90.0 * p.scale) {
    if (TRANSLUCENT && T.plate.a > 0.5) {
      let depth = max(0.0, -sd / p.scale);
      let lipLight = exp(-abs(depth - 1.4) * 1.3);
      let edge = exp(-abs(depth - 11.0) * 0.10);
      col = col * (0.65 + 0.33 * edge) + T.plate.rgb * lipLight * keyLevel(amb) * 0.42;
      col += vec3f(0.015) * clamp(0.7 - p.q.y / p.b.y, 0.0, 1.0);
      col += T.plate.rgb * edge * (0.069 + 0.045 * max(0.0, -p.q.y / p.b.y)) / max(F.exposure, 1e-3);
      col *= mix(coverLight(p.px.y), 1.0, edge * 0.57);
      col += illumination(p.px) * 0.18 + vec3f(0.006, 0.012, 0.014) * max(0.0, -p.q.y / p.b.y);
      col += vec3f(0.006, 0.008, 0.005) * edge / max(F.exposure, 1e-3);
      // The centre is backed by the socket bank. The clear mounting
      // strip around its perimeter still shows the board below it.
      transmission = 0.36 * (1.0 - smoothstep(13.0, 32.0, depth));
      col += T.plate.rgb * (0.026 + (0.23 + 0.32 * edge) * transmission) / max(F.exposure, 1e-3);
    } else {
      let depth = max(0.0, -sd / p.scale);
      let coat = T.plate.rgb * (1.03 - dot(p.q / p.b, vec2f(0.08, 0.20))) / max(F.exposure, 1e-3);
      col = mix(col, coat, 0.85 * smoothstep(0.6, 2.7, depth));
    }
    let cq = (abs(p.q) - p.b) / p.scale + vec2f(12.0);
    if (max(abs(cq.x), abs(cq.y)) < 7.0) {
      col = mix(col, fastener(col, cq, p, amb), select(1.0, 0.84, TRANSLUCENT));
      transmission *= smoothstep(4.8, 6.8, length(cq));
    }
  }
  o.col = col;
  o.cov = coverage(sd) * (1.0 - transmission);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}

// Project the guide into the clear material *below* the switches. A
// quarter-resolution field collects overlapping sources in linear light.
// The shoulders, opaque parts and dark lens sockets mask that field in
// the full-size material pass. Clip and support use the same coordinates.
struct Guide {
  @builtin(position) pos: vec4f,
  @location(0) q: vec2f,
  @location(1) @interpolate(flat) bounds: vec4f,
  @location(2) @interpolate(flat) color: vec4f,
  @location(3) @interpolate(flat) drive: f32,
  @location(4) @interpolate(flat) flags: u32,
  @location(5) @interpolate(flat) center: vec2f,
  @location(6) @interpolate(flat) offset: vec2f,
};

const GUIDE_REACH = ${f(guideRadius)};
const GUIDE_SHAPE = vec2f(1.42, ${f(guideAxis)});
const INSERT_REACH = ${f(insertRadius)};

@vertex fn vsGuide(@builtin(vertex_index) vi: u32, p: PrimIn) -> Guide {
  let flags = p.info.y;
  let primary = (flags & PRIMARY) != 0u;
  let enabled = p.info.x == ${K.keycap}u && (primary || ((flags & GUIDED) != 0u && p.state.y > 0.0));
  let scale = max(p.state.z, 0.5);
  let b = p.rect.zw * (0.5 / scale);
  let center = p.rect.xy + p.rect.zw * select(p.state.xw, vec2f(0.5), primary);
  let axis = select(GUIDE_SHAPE.yx, GUIDE_SHAPE, (flags & UPRIGHT) != 0u);
  let reach = select(vec2f(GUIDE_REACH) / axis, b + INSERT_REACH, primary) * scale;
  let lo = max(center - reach, p.clip.xy);
  let hi = min(center + reach, p.clip.zw);
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u));
  let px = lo + corner * max(hi - lo, vec2f(0.0));
  var o: Guide;
  o.pos = select(vec4f(0.0, 0.0, 0.0, 1.0), vec4f((px * F.invTarget * 2.0 - 1.0) * vec2f(1.0, -1.0), 0.0, 1.0), enabled);
  o.q = (px - center) / scale;
  o.bounds = vec4f(b, p.shape.xy / scale);
  o.color = select(p.color, vec4f(0.0), primary);
  o.drive = select(p.state.y, 1.0, primary) * (1.0 - p.shape.w * 0.23);
  o.flags = flags;
  o.center = center;
  o.offset = (center - p.rect.xy) / scale - b;
  return o;
}

@fragment fn fsGuide(i: Guide) -> @location(0) vec4f {
  var radiance: vec3f;
  let b = max(i.bounds.xy, vec2f(0.5));
  let outside = max(0.0, sdShape(i.q + i.offset, b, i.bounds.z, i.bounds.w));
  if ((i.flags & PRIMARY) != 0u) {
    // Primary translucent key (Resume): amber glows ONLY out through the
    // bottom-centre lower edge; the top and sides stay sealed in a dark gasket.
    let nx = i.q.x / b.x;
    let ny = i.q.y / b.y;
    let bottomOnly = smoothstep(0.35, 0.96, ny);
    let centerBand = exp(-nx * nx * 2.8);
    let fall = exp(-outside * 0.16) * (1.0 - smoothstep(0.45 * INSERT_REACH, INSERT_REACH, outside));
    radiance = vec3f(1.0, 1.52, 2.2) * fall * bottomOnly * centerBand * 0.065;
  } else {
    // Tight horizontally around the lamp column; reaches across the rail joint
    // onto the facing shoulder bevel of the next switch without fogging the case.
    let axis = select(GUIDE_SHAPE.yx, GUIDE_SHAPE, (i.flags & UPRIGHT) != 0u);
    let d = length(i.q * axis);
    let scatter = exp(-0.0022 * d * d) * (1.0 - smoothstep(0.74 * GUIDE_REACH, GUIDE_REACH, d));
    let fall = exp(-outside * 0.072);
    radiance = vec3f(1.0, 1.24, 1.72) * scatter * fall * 0.135;
  }
  let light = ledColor(i.color, i.flags, i.center) * i.drive;
  return vec4f(radiance * light, 0.0);
}

fn illumination(px: vec2f) -> vec3f {
  return textureSampleLevel(incident, lin, px * F.invTarget, 0.0).rgb;
}

fn shadeKeycap(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  // Pressed, the cap drops along Z: seen from the front it shrinks a little into its socket, its shadow shortens
  // and the socket's lip covers more of its edge.
  let low = (p.flags & LOW_KEY) != 0u;
  let primary = (p.flags & PRIMARY) != 0u;
  let frosted = TRANSLUCENT && T.cap.a > 0.05;
  let resinGap = select(select(3.05, 3.28, primary), 2.63, low);
  let gap = (select(select(2.0, 1.36, low), resinGap, frosted) + p.press) * p.scale;
  let rise = max(T.capOptics.y * p.scale * (1.0 - p.press), 0.25);
  if (sd >= 0.5) {
    let ring = (1.0 - smoothstep(0.0, 1.5 * p.scale, abs(sd - 1.5 * p.scale))) * select(0.0, 1.0, (p.flags & 8u) != 0u);
    var glow = vec3f(ring) * 1.4;
    if (TRANSLUCENT && primary && T.primary.a > 0.05) {
      let foot = p.scale * select(0.16, 0.25, low);
      let cb = p.b - vec2f(gap, gap + foot);
      let dq = p.q / max(cb, vec2f(1.0));
      let source = ledColor(vec4f(0.0), 0u, p.px);
      let bottomCenter = smoothstep(0.32, 0.96, dq.y) * exp(-dq.x * dq.x * 2.4);
      glow += source * T.led2.a * bottomCenter * 0.085 * exp(-max(sd, 0.0) / (1.45 * p.scale)) * (1.0 - smoothstep(1.6, 3.8, sd / p.scale));
    }
    let underKey = smoothstep(-0.1, 0.8, p.q.y / max(p.b.y, 1.0)) * (1.0 - smoothstep(1.8 * p.scale, 3.6 * p.scale, sd));
    let sh = select(0.0, dropShadow(sd - p.q.y / p.b.y * rise * 0.4, rise, 0.16) * underKey, frosted);
    return Shaded(vec3f(0.0), 0.0, glow, sh);
  }
  // The foot recedes into the socket. Its retaining lip is visible
  // below the skirt, even when viewed straight on.
  let foot = select(0.0, p.scale * select(0.16, 0.25, low), frosted);
  let centerQ = p.q + vec2f(0.0, foot);
  let cb = p.b - vec2f(gap, gap + foot);
  let cr = max(p.r - gap * 0.5, 0.0);
  let cch = max(p.ch - gap * 0.4, 0.0);
  let csd = sdShape(centerQ, cb, cr, cch);
  let isActive = (p.flags & 2u) != 0u;
  let guided = (p.flags & GUIDED) != 0u;
  let lamp = select(vec2f(-cb.x + 8.0 * p.scale, 0.0),
    (vec2f(p.value, p.emitterY) * 2.0 - 1.0) * p.b, guided);
  let delta = (p.q - lamp) / p.scale;
  var local = 0.0;
  if (p.led > 0.0) {
    let emitter = delta * select(vec2f(0.58, 1.0), vec2f(1.0, 0.58), !guided || (p.flags & UPRIGHT) != 0u) / 11.4;
    local = exp(-dot(emitter, emitter) * select(1.0, select(0.92, 0.72, low), frosted));
  }
  // The socket and the cap's shadow on its floor.
  var col = vec3f(0.0);
  if (csd > -0.5) {
    let sg = sdGrad(p.q, p.b, p.r, p.ch);
    col = shadeSocket(p, sd, sg, amb, select(p.led, 0.0, guided));
    if (frosted) {
      let outer = 1.0 - smoothstep(0.0, 1.0, abs(sd / p.scale + 0.44));
      var rimTint = T.plate.rgb * 1.15;
      // Dark smoked gasket around the top and sides of primary keys (never pitch-black #000),
      // and a rich dark-jade recessed groove around translucent switches.
      col *= select(select(1.04, 1.18, low), 0.72, primary);
      col += select(T.plate.rgb * 0.068, vec3f(0.020, 0.023, 0.021), primary) * smoothstep(-1.4, -0.30, sd / p.scale);
      if (primary) {
        let bcx = p.q.x / max(p.b.x * 0.62, 1.0);
        let bottomCenter = smoothstep(0.32, 0.96, p.q.y / max(p.b.y, 1.0)) * exp(-bcx * bcx);
        rimTint = vec3f(0.028, 0.036, 0.034) + T.primary.rgb * 0.08 * bottomCenter;
        let lowerEdge = 1.0 - smoothstep(0.0, 2.0, csd / p.scale);
        col += ledColor(vec4f(0.0), 0u, p.px) * T.led2.a * 0.24 * lowerEdge * bottomCenter;
      }
      let outerLight = 0.28 + 0.72 * clamp(-sg.y * 0.65 - sg.x * 0.45, 0.0, 1.0);
      col += (rimTint + select(vec3f(0.022), vec3f(0.020), primary)) * outer * outerLight * select(0.20, 0.22, primary) / max(F.exposure, 1e-3);
    }
    if (guided) { col += ledColor(p.color, p.flags, p.px) * p.led * T.led2.a * local * select(0.41, 0.22, frosted); }
    col *= 1.0 - select(0.6, 0.12, TRANSLUCENT && T.cap.a > 0.05) * exp(-max(csd, 0.0) / rise) * step(0.0, csd);
  }
  // The cap: a dished top and a rounded shoulder.
  // The long bank keys sit almost flush. Square instrument keys keep
  // their taller shoulders and longer travel.
  let wide = smoothstep(1.15, 1.85, cb.x / max(cb.y, 0.5));
  let resinSkirt = select(select(0.94, 0.98, primary), 0.86, low);
  let skirt = min(min(cb.x, cb.y) * 0.36, rise * select(select(mix(2.40, 1.16, wide), 0.57, low), resinSkirt, frosted));
  let faceShift = select(0.27, 0.17, primary);
  let faceQ = centerQ + vec2f(0.0, skirt * select(0.41, faceShift, frosted));
  let faceB = max(cb - vec2f(skirt), vec2f(0.5));
  let faceRadius = min(cr, min(faceB.x, faceB.y) * select(0.25, 0.31, frosted));
  let faceSd = sdShape(faceQ, faceB, faceRadius, cch);
  let shoulder = min(select(3.0, 2.6, frosted) * p.scale, min(faceB.x, faceB.y));
  let dish = clamp(length(p.q / max(cb, vec2f(1.0))), 0.0, 1.0);
  let dq = p.q / max(cb, vec2f(1.0));
  let wall = smoothstep(-0.5, 1.0, faceSd);
  let side = sdGrad(faceQ, faceB, select(cr, faceRadius, frosted), cch);
  var n = bevelNormal(side, faceSd, shoulder, 1.2);
  n = normalize(n + vec3f(-dq * 0.08 * (1.0 - dish), 0.0));
  var capBase = select(T.cap.rgb, T.primary.rgb, primary);
  if (TRANSLUCENT && primary && T.primary.a > 0.05) {
    // The accent insert is a second thickness of the same dyed resin.
    capBase *= capBase * mix(vec3f(1.0), capBase, 0.62);
  }
  if (p.color.a > 0.5 && (p.flags & 8192u) == 0u) { capBase = p.color.rgb; }
  let capTrans = select(T.cap.a, T.primary.a, primary);
  let lip = 1.0 - smoothstep(0.0, 4.0 * p.scale, -csd);
  let ao = (1.0 - 0.18 * p.press) * (1.0 - 0.45 * p.press * lip);
  let keyLvl = keyLevel(amb);
  let keyL = (0.35 + 0.65 * max(dot(n, KEY_N), 0.0)) * keyLvl;
  let frCap = schlick(vec3f(0.04), n.z);
  let envCap = envSpec(p.px, n, T.capOptics.x, p.depth + 10.0 * p.scale, amb);
  let capDiff = capBase * (amb * 0.55 + vec3f(keyL)) * ao;
  var cap = capDiff * (vec3f(1.0) - frCap) + (envCap * frCap * (1.0 - T.capOptics.x * 0.6) + keySpec(n, T.capOptics.x, vec3f(0.04)) * keyLvl) * ao;
  if (TRANSLUCENT && capTrans > 0.05) {
    let gl = glass(p.px, n, T.capOptics.z, mix(0.6, 1.2, 1.0 - smoothstep(0.0, shoulder * 2.0, -csd)), p.depth, T.capOptics.x, T.capSigma.rgb);
    opticalOffset = gl.tdir.xy * coverage(csd);
    transmissionWeight = 0.14 * capTrans * (1.0 - p.led * local) * coverage(csd);
    // The stem's cross shows through frosted resin as a subtle, darker refracted silhouette.
    var stemMod = 1.0;
    let stemVis = smoothstep(14.0, 24.0, cb.y / p.scale) * select(1.0, 0.45, isActive);
    if (stemVis > 0.0) {
      let arm = max(0.5, min(cb.x, cb.y) * select(0.32, 0.38, low));
      let cross = 1.0 - smoothstep(0.06, 0.32, min(abs(p.q.x), abs(p.q.y)) / arm);
      let dist = length(p.q) / arm;
      let hub = max(1.0 - smoothstep(0.16, 0.56, dist), cross * (1.0 - smoothstep(0.70, 1.12, dist)));
      let stemRing = 1.0 - smoothstep(0.0, 0.26, abs(dist - 0.86));
      stemMod = 1.0 - select(0.14, 0.18, low) * hub * stemVis + 0.05 * stemRing * stemVis;
    }
    // Frosted resin scatters the studio light back in its own colour, preserving
    // saturated jade rather than shifting red across the whole cap. A latched key
    // lifts the translucent diffuser slightly even with the lamp off.
    let latched = select(vec3f(1.22, 1.16, 1.14), vec3f(1.24, 1.22, 1.20), low);
    let backing = select(vec3f(0.96, 1.16, 1.14), latched, isActive);
    let body = capBase * select(0.98, 1.08, isActive || primary) * (amb * 0.55 + vec3f(keyL)) * RESIN_SCATTER * select(backing, vec3f(1.06, 0.96, 0.86), primary);
    var through = (gl.col * 0.12 + body * select(KEY_RETURN, TAB_RETURN, low)) * stemMod;
    // The key's own LED warms the resin internally near the lamp without washing out the dish.
    if (p.led > 0.0) {
      through += ledColor(p.color, p.flags, p.px) * vec3f(1.0, 0.92, 0.72) * p.led * 0.095 * local * local;
    }
    cap = mix(cap, through * (vec3f(1.0) - frCap) + envCap * frCap, capTrans) * ao;
  }
  // Shoulder facets turn away from the softbox. The broad front
  // skirt falls into shadow sooner than either side wall.
  let flank = clamp(faceSd / max(skirt, 0.5), 0.0, 1.0);
  let skirting = clamp(0.58 - dot(side, vec2f(0.14, 0.29)) - 0.095 * flank, 0.105, 1.0);
  cap *= mix(1.0, skirting, wall) * (1.0 - 0.11 * dq.y + mix(0.05, 0.064, min(1.0, 2.0 * capTrans)) * (hash21(floor(p.q)) - 0.5));
  cap += vec3f((1.0 - smoothstep(0.0, p.scale, abs(faceSd))) * max(0.0, -side.y - side.x * 0.5) * 0.066 * keyLevel(amb));
  if (TRANSLUCENT && capTrans > 0.05) {
    // Machined translucent shoulder, narrow bright specular lip, and darker satin dish.
    var rimLight = amb * 0.52;
    if (!BAKE) {
      let rimN = normalize(vec3f(side * 0.94, 1.0));
      rimLight = max(envSpec(p.px, rimN, 0.18, 14.0 * p.scale, amb), rimLight);
    }
    let edgeIn = -csd / p.scale;
    let faceIn = -faceSd / p.scale;
    let top = clamp(-side.y - 0.35 * side.x, 0.0, 1.0);
    let returnLight = smoothstep(0.0, 1.0, side.y + 0.42 * side.x);
    // Narrow crisp specular lip (~1 px) on the outer bevel, subtle dark undercut,
    // and cohesive dark-jade shoulder transitioning cleanly into the satin dish.
    let specLip = 1.0 - smoothstep(0.0, 1.00, abs(edgeIn - 0.85));
    let outerUndercut = 1.0 - smoothstep(0.0, 1.20, abs(edgeIn - 2.15));
    let stepRidge = 1.0 - smoothstep(0.0, 0.95, abs(faceIn - 0.45));
    let stepShadow = 1.0 - smoothstep(0.0, 1.15, abs(faceIn + 0.55));
    if (!primary) {
      let dishTone = mix(select(1.00, 1.04, low), 0.96, wall);
      cap *= dishTone;
    }
    cap += (wall * 0.04 + specLip * 0.13) * (rimLight * vec3f(0.12) + capBase * keyLevel(amb) * 0.85);
    // Restrained jade internal scatter so the shoulder never turns into a pale cyan frame.
    let scatter = select(vec3f(0.0), capBase * (0.075 + 0.095 * wall) * vec3f(0.94, 1.12, 1.10), !primary);
    let cloud = select(0.016, select(0.024, 0.022, low), isActive);
    cap += (vec3f(cloud) * (1.0 - wall) + scatter) / max(F.exposure, 1e-3);
    // Delicate internal caustic along the polished bottom and right lips.
    let lowerRim = 1.0 - smoothstep(0.1, 1.25, abs(edgeIn - 0.90));
    let lipTint = capBase * vec3f(0.84, 1.12, 1.10) * (0.14 * wall + 0.24 * lowerRim) * returnLight;
    cap += lipTint * (keyLevel(amb) + 0.20 / max(F.exposure, 1e-3));
    // Apply narrow outer specular lip, subtle machined undercut, and concave inner dish step
    // (top inner step sits in shadow while the lower inner lip catches soft return light).
    let undercutStrength = select(select(0.30, 0.26, isActive), 0.34, primary);
    cap *= 1.0 - outerUndercut * top * undercutStrength;
    cap *= 1.0 - 0.22 * stepShadow * top;
    let lipScale = select(1.0, 0.38, primary);
    cap += (capBase * 0.34 + vec3f(0.044, 0.058, 0.057)) * specLip * (0.14 + 0.86 * top) * lipScale / max(F.exposure, 1e-3);
    cap += (capBase * 0.14 + vec3f(0.012, 0.018, 0.017)) * stepRidge * (0.20 + 0.80 * returnLight) * lipScale / max(F.exposure, 1e-3);
    // Keep the outer dark edge crisp along the lower skirt.
    cap *= 1.0 - 0.18 * lowerRim * max(0.0, side.y) * (1.0 - select(0.0, 0.65, primary));
    if (low) {
      let shade = 0.94 + 0.045 * smoothstep(0.45, 1.0, -dq.x);
      cap *= mix(shade, 1.0, wall);
    }
    // Facets on the two ends reflect the sky through a shorter path.
    let end = smoothstep(0.72, 1.0, abs(dq.x));
    cap += capBase * (0.014 + 0.06 * wall) * end * select(1.0, 0.25, primary);
    if (!primary) {
      let light = coverLight(p.px.y);
      let across = select(0.70, 1.0, low) * (1.0 - 0.48 * wall);
      let fill = select(vec3f(0.0), (vec3f(0.005) + 0.085 * capBase) / max(F.exposure, 1e-3), F.caseHeight > 0.0);
      cap += fill * (1.0 - 0.58 * wall) * select(1.0, 0.78, low || isActive);
      cap *= mix(1.0, max(light, select(0.68, 0.58, low)), across);
    }
    if (!low) {
      var grazing = 0.0;
      if (faceIn < 12.0) { grazing = exp(-abs(faceIn - 1.1) * 0.85); }
      var innerLip = 0.0;
      if (edgeIn < 7.0) { innerLip = exp(-abs(edgeIn - 0.85) * 1.55); }
      let sideLight = 0.42 + 0.58 * returnLight;
      if (primary) {
        // Translucent amber primary cap (Resume): deep burnt copper-orange flanks
        // contrasting against an incandescent golden-amber bottom-centre edge,
        // soft upper-left heart behind "esu", and crisp narrow top specular rim.
        let insertLight = ledColor(vec4f(0.0), 0u, p.px);
        let botOff = vec2f(dq.x * 1.75, (dq.y - 0.66) * 1.95);
        let midOff = vec2f((dq.x + 0.12) * 1.65, (dq.y + 0.14) * 1.75);
        let coreBot = exp(-dot(botOff, botOff));
        let coreMid = exp(-dot(midOff, midOff));
        let botCenter = smoothstep(0.18, 0.96, dq.y) * exp(-dq.x * dq.x * 2.4);
        // Sculpt flanks into deeper burnt copper so corners & sides never form a flat peach frame.
        let flankDark = wall * (1.0 - botCenter) * (0.34 + 0.34 * smoothstep(-0.2, 0.9, dq.x) + 0.20 * smoothstep(0.1, 0.95, dq.y));
        cap *= vec3f(1.02, 0.86, 0.74) * (1.0 - 0.36 * flankDark);
        cap += insertLight * (0.024 + 0.155 * coreBot + 0.145 * coreMid);
        // Incandescent golden-amber edge focused tightly at bottom-centre.
        cap += insertLight * vec3f(1.05, 0.88, 0.52) * (0.095 * wall + 0.135 * innerLip) * botCenter;
        // Selective pale-amber specular highlight on the upper-left shoulder lip.
        let topLeftBias = 0.25 + 0.75 * clamp(-dq.x * 0.9 + 0.35, 0.0, 1.0);
        cap += vec3f(0.28, 0.16, 0.065) * specLip * top * topLeftBias / max(F.exposure, 1e-3);
      } else {
        cap += capBase * vec3f(0.84, 1.12, 1.08) * (0.09 * grazing + 0.15 * innerLip) * sideLight;
        if (isActive) {
          // Frosted diffuser lift on active keys; warm amber stays tight around lamp.
          cap += vec3f(0.014, 0.020, 0.018) * (1.0 - wall) / max(F.exposure, 1e-3);
        } else {
          cap *= mix(vec3f(0.92, 1.02, 1.00), vec3f(1.0), wall);
          cap += capBase * vec3f(0.84, 1.12, 1.10) * 0.22 * returnLight * innerLip;
          cap += capBase * (0.036 + 0.06 * grazing) * (1.0 - wall);
        }
      }
    }
    // Internal acrylic transmission from the key's own lamp: softly warms the frosted
    // glass around the lamp and catches a controlled warm highlight along the left bevels.
    if (p.led > 0.0) {
      let footLight = exp(-max(0.0, edgeIn) * 0.85);
      let lampLight = ledColor(p.color, p.flags, p.px) * p.led;
      let lcx = delta.x / 10.5;
      let lampCol = exp(-lcx * lcx);
      let bevelCatch = (specLip + lowerRim) * lampCol * (0.30 + 0.70 * smoothstep(0.35, 1.0, abs(dq.y)));
      let bodyWarm = exp(-dot(delta / vec2f(22.0, 16.0), delta / vec2f(22.0, 16.0)));
      cap += lampLight * vec3f(1.0, 0.90, 0.68) * (local * (0.022 + 0.022 * wall + footLight * (0.042 + 0.055 * returnLight)) + bevelCatch * 0.058 + bodyWarm * 0.018 * (1.0 - wall));
      let hot = local * local * min(1.0, hwLuma(lampLight)) * select(0.24, 0.34, low);
      cap *= vec3f(1.0) - vec3f(0.06, 0.20, 0.30) * hot;
      cap += lampLight * vec3f(1.0, 0.90, 0.68) * local * local * select(0.018, 0.034, low);
    }
  } else if (!primary && T.capSigma.a < 0.5 && T.cap.r < 0.06) {
    // The latched key has a pale diffuser. It remains visible with the
    // current turned off. The moulded return has no diffuser.
    // The inactive tab is recessed under the rail lip, which cuts
    // the ambient reflection across its face.
    let lift = select(0.009, 0.030, low && isActive);
    if (low && !isActive) { cap *= 0.93; }
    // Grazing light catches the sloping top-left shoulder. Leave the
    // narrow bottom skirt in the shadow of the raised face.
    let gleam = max(0.0, -side.x * 0.62 - side.y * 0.53);
    cap += vec3f(0.021 * gleam * wall * (1.0 - flank)) / max(F.exposure, 1e-3);
    if (isActive && !low) { cap += vec3f(0.007 * (1.0 - wall)) / max(F.exposure, 1e-3); }
    cap += vec3f(lift * (1.0 - 0.15 * dq.y)) * (1.0 - wall) * ao / max(F.exposure, 1e-3);
  } else if (primary && T.capSigma.a < 0.5) {
    cap *= vec3f(1.28, 0.84, 0.72);
  }
  // Glazed ceramic wears a clear coat.
  if (T.capSigma.a > 0.0) {
    cap += envSpec(p.px, n, 0.04, p.depth + 10.0 * p.scale, amb) * schlick(vec3f(0.04), n.z) * T.capSigma.a * 0.6;
  }
  // The cap's top edge catches the key: a crisp rim, brightest where it faces the light, darkest opposite, so a row of
  // dark caps reads as caps rather than one strip.
  let facing = max(dot(side, KEY_N_XY), 0.0);
  let rim = 1.0 - smoothstep(0.5 * p.scale, 1.6 * p.scale, -csd);
  cap += vec3f(rim * (0.25 + 0.75 * facing) * 0.078 * keyLevel(amb) * ao);
  let inCap = coverage(csd);
  if (frosted && !primary) {
    // Light reaches the neighbouring switch through the foot of its
    // clear skirt. The dark gasket blocks it except on the polished edge.
    let transmitted = illumination(p.px);
    let gasket = 1.0 - smoothstep(0.0, 1.12, abs(sd / p.scale + 0.5));
    col += transmitted * (select(0.08, 0.14, guided) + 0.38 * gasket);
    let heel = 1.0 - smoothstep(0.0, 1.6, abs(csd / p.scale + 0.85));
    let receiving = !guided || p.led <= 0.0;
    if (receiving) {
      // Delicate, localized warm golden catch on the facing outer lip & shoulder
      // bevel of the adjacent switch (always dimmer than the emitting key's rim).
      let shoulderReturn = 1.0 - smoothstep(0.25, 2.4, abs(faceSd / p.scale + 0.6));
      let catchTint = vec3f(1.04, 0.90, 0.68);
      cap += transmitted * catchTint * (0.05 + 0.72 * wall + heel * 2.15);
      if (heel > 0.0 || shoulderReturn > 0.0) {
        let footPx = p.px + side * clamp(-csd + 2.0 * p.scale, 0.0, 14.0 * p.scale);
        let footLightIn = illumination(footPx);
        cap += footLightIn * catchTint * (heel * 0.95 + shoulderReturn * 1.45);
      }
    } else {
      cap += transmitted * (0.08 * wall + 0.12 * heel);
    }
    if (low) {
      let returnLight = max(0.0, side.y + 0.31 * side.x);
      cap += (capBase * vec3f(0.84, 1.12, 1.10) + vec3f(0.022)) * heel * returnLight * keyLevel(amb);
      cap += capBase * 0.08 * (1.0 - smoothstep(0.3, 1.8, abs(faceSd / p.scale + 1.0)));
      cap += capBase * 0.08 * smoothstep(0.5, 1.0, dq.y);
    }
  }
  col = mix(col, cap, inCap);
  // Focus ring, outside the socket.
  let ring = (1.0 - smoothstep(0.0, 1.5 * p.scale, abs(sd - 1.5 * p.scale))) * select(0.0, 1.0, (p.flags & 8u) != 0u);
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(ring) * 1.4;
  if (TRANSLUCENT && primary && capTrans > 0.05) {
    // Bottom-centre amber glow through the lower edge only; top and sides stay dark gasket.
    let source = ledColor(vec4f(0.0), 0u, p.px);
    let bottomCenter = smoothstep(0.32, 0.96, dq.y) * exp(-dq.x * dq.x * 2.4);
    o.col += source * T.led2.a * lip * bottomCenter * vec3f(0.42, 0.26, 0.14);
    o.glow += source * T.led2.a * bottomCenter * 0.085 * exp(-max(sd, 0.0) / (1.45 * p.scale)) * (1.0 - smoothstep(1.6, 3.8, sd / p.scale));
  }
  // A standing cap shades only under its lower edge, fading to zero well inside the
  // quad margin so neighbouring gaps never show a clipped shadow seam.
  if (frosted && sd > -0.5) {
    let underKey = smoothstep(-0.1, 0.8, p.q.y / max(p.b.y, 1.0)) * (1.0 - smoothstep(1.8 * p.scale, 3.6 * p.scale, sd));
    o.shade = dropShadow(sd - p.q.y / p.b.y * rise * 0.4, rise, 0.16) * underKey;
  } else {
    o.shade = 0.0;
  }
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
  var col = shadeSocket(p, sd, g, amb, 0.0) * 0.26;
  // A smoked diffuser and one polished cut remain with the power off.
  let edge = smoothstep(0.45, 0.95, across);
  col += vec3f(0.020 + 0.007 * core) * (1.0 - edge) / max(F.exposure, 1e-3);
  col += vec3f(0.085) * (1.0 - smoothstep(0.0, 0.9, abs(sd + 0.55))) * max(0.0, g.y + 0.45 * g.x);
  if (isRound) {
    // An unpowered pinhole still catches the softbox on its domed lens.
    let uv = p.q / max(rr, 0.5);
    let glint = uv + vec2f(0.29, 0.38);
    col += (vec3f(0.016 + 0.026 * core) + vec3f(0.21 * exp(-dot(glint, glint) * 15.0))) * keyLevel(amb);
  }
  // Wide diffusers spread the current across the entire rectangular lens.
  let broad = !isRound && min(p.b.x, p.b.y) > 5.0 * p.scale;
  let drive = select(mix(0.13, 0.74, core), mix(0.24, 0.38, core), broad);
  let intensity = min(1.0, hwLuma(lc));
  // A deep channel has a dark retaining wall even under power.
  let slot = !isRound && p.b.y > 2.5 * p.b.x;
  let diffuser = select(1.0, 1.0 - smoothstep(0.58, select(1.06, 1.18, TRANSLUCENT), across), slot);
  let phosphor = select(0.09, 0.48, slot && TRANSLUCENT);
  if (slot && TRANSLUCENT) {
    // Smoked dark glass capsule when unlit; bright creamy white-gold core
    // into rich tangerine edges when powered.
    let power = clamp(intensity * p.led, 0.0, 1.0);
    let smokedBody = vec3f(0.022, 0.025, 0.026) * (0.86 + 0.22 * (1.0 - edge)) / max(F.exposure, 1e-3);
    col = mix(smokedBody, col * 0.36, power);
    // Tiny crisp specular bead on the top cap of the unlit smoked glass lens.
    let topCap = 1.0 - smoothstep(0.0, 0.72, abs((p.q.y + p.b.y) / p.scale - 0.95));
    col += vec3f(0.045, 0.054, 0.058) * topCap * (1.0 - power) * (1.0 - edge) / max(F.exposure, 1e-3);
    // Warm amber diffuser body with saturated tangerine edges.
    col += lc * vec3f(0.26, 0.23, 0.12) * p.led * diffuser;
  }
  let filament = select(core * core, core * core * core, slot && TRANSLUCENT);
  col += (lc * p.led * drive * select(vec3f(1.0), vec3f(0.32, 0.26, 0.11), slot && TRANSLUCENT) + select(vec3f(1.0, 0.84, 0.40), vec3f(1.0, 0.94, 0.74), slot && TRANSLUCENT) * (phosphor * filament * p.led * intensity)) * diffuser;
  let glint = 1.0 - smoothstep(0.0, 0.85, abs(sd + 0.8));
  col += vec3f(0.024 * glint * max(0.0, -g.x - g.y));
  o.col = col;
  o.cov = coverage(sd);
  // Local bounce onto the walls and plate round the groove.
  // finishSurface weights the spill by uncovered area. A second hard cutoff at
  // the lens boundary leaves a dark line when it crosses a pixel centre.
  if (slot && TRANSLUCENT) {
    // Sleek recessed pocket rim around the smoked capsule; soft amber diffusion when lit.
    let ring = 1.0 - smoothstep(0.0, 0.56, sd / p.scale);
    let bevel = 1.0 - smoothstep(0.0, 0.55, abs(sd / p.scale - 0.48));
    let power = clamp(intensity * p.led, 0.0, 1.0);
    let collarOff = vec3f(0.008, 0.013, 0.013) + vec3f(0.022, 0.032, 0.032) * bevel * max(0.0, g.y + 0.4 * g.x);
    let collarOn = lc * p.led * vec3f(0.22, 0.16, 0.08);
    let collar = mix(collarOff, collarOn, power);
    let coreCov = 1.0 - smoothstep(-0.65, 0.30, sd / p.scale);
    o.col = mix(collar, col, coreCov);
    o.cov = max(o.cov, ring * mix(0.76, 0.56, power));
  }
  o.glow = lc * p.led * T.led2.a * select(0.30, 0.19, slot && TRANSLUCENT) * exp(-max(sd, 0.0) / (select(2.05, 2.4, slot && TRANSLUCENT) * p.scale)) * (1.0 - smoothstep(3.6, 7.6, sd / p.scale));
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
  // The skirt is cut into narrow flutes. The top is turned on a lathe,
  // so its specular lobe follows the tangent around the face.
  let r = rho / R;
  let edge = smoothstep(0.84, 0.89, r);
  let flute = cos(phi * 68.0);
  let tangent = vec2f(-dir.y, dir.x);
  let grain = 0.025 * cos(4.3 * rho / p.scale) + 0.05 * (hash21(floor(p.q)) - 0.5);
  let n = normalize(vec3f(dir * (edge * 1.4 + grain) + tangent * (edge * flute * 0.26), 1.0));
  let axisLight = dot(tangent, vec2f(0.63, -0.776));
  let lobe = axisLight * axisLight;
  let sweep = 0.15 + 0.49 * lobe + 0.36 * pow(lobe, 6.0) + grain;
  let sheen = sweep * mix(1.0, 0.23 + 0.16 * flute, edge);
  let reflected = litMetal(T.metal.rgb, n, T.metal.a, 1.0, p.px, p.depth + 14.0 * p.scale, amb, sheen);
  let radiusEdge = 1.0 - smoothstep(0.0, 0.04, abs(r - 0.865));
  var col = reflected * (0.60 + 0.38 * sweep) * (1.0 - edge * 0.57) * (0.94 - 0.17 * dir.y);
  col += T.metal.rgb * radiusEdge * (0.54 - 0.38 * dir.y);
  // Engraved radial witness line, with a reflected lip.
  let a = (p.value * 270.0 - 135.0) * 0.017453293;
  let axis = vec2f(sin(a), -cos(a));
  let along = dot(p.q, axis);
  let off = abs(dot(p.q, vec2f(-axis.y, axis.x)));
  let cut = length(vec2f(off, max(0.0, abs(along - 0.59 * R) - R * 0.17))) - min(1.35 * p.scale, 0.066 * R);
  col += T.metal.rgb * (1.0 - smoothstep(0.0, p.scale, abs(cut - p.scale))) * 0.21;
  col = mix(col, vec3f(0.023) + ledColor(p.color, p.flags, p.px) * p.led, coverage(cut));
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(length(p.q - vec2f(0.0, p.depth * 0.6)) - R, p.depth, 0.5);
  return o;
}

/**
 * A machined toggle as the podium's CSS draws it: an opaque collar (34 px), a bezel ring inset 3 px, a dark well and an
 * 8 x 19 px bat thrown up when ON, dropped and foreshortened when OFF. Only the curved metal handle reflects
 * nearby lights. The ring has its own diffuser, so even a green lamp beside the switch cannot turn it on.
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
  // A six-flat locknut surrounds the pivot. Keep the status diffuser
  // inside the nut so its state never depends on a scene reflection.
  let facet = floor((atan2(dir.y, dir.x) + 0.5235988) / 1.04719755);
  let facetDir = vec2f(cos(facet * 1.04719755), sin(facet * 1.04719755));
  let flat = dot(facetDir, p.q) - 0.875 * R;
  let silver = vec3f(0.65, 0.63, 0.58);
  let cut = 1.0 - smoothstep(0.0, 0.12 * R, abs(flat));
  let bevel = 0.31 - dot(facetDir, vec2f(0.12, 0.25));
  let thread = 0.51 + 0.47 * cos((rho / R - 0.71) * 43.0);
  let nut = silver * (bevel + cut * 0.24 + 0.05 * hash21(floor(p.q))) * keyLevel(amb);
  col = mix(col, nut, smoothstep(0.71, 0.83, rho / R));
  col = mix(col, silver * (0.09 + thread * (0.21 - 0.15 * dir.y)), 1.0 - smoothstep(0.08, 0.19, abs(rho / R - 0.64)));
  col = mix(col, select(ringOff, ringOn, on), 1.0 - smoothstep(0.035, 0.085, abs(rho / R - 0.54)));
  let well = 1.0 - smoothstep(R * 0.37, R * 0.49, rho);
  var wellCol = vec3f(0.01) * (amb * 0.55 + vec3f(keyLight(vec3f(0.0, 0.0, 1.0), amb))) * (0.55 + 0.45 * clamp(-p.q.y / R + 0.5, 0.0, 1.0));
  // The bat: a brushed capsule along the throw (up or +x ON). A slide's longer slot lengthens its travel.
  let up = select(vec2f(1.0, 0.0), vec2f(0.0, -1.0), vertical);
  let ext = max(max(p.b.x, p.b.y) - R, 0.0);
  let s0 = select(-0.49 * R - ext, -0.12 * R, on);
  let s1 = select(0.01 * R, 0.59 * R + ext, on);
  let along = clamp(dot(p.q, up), s0, s1);
  let tipAt = select(s0, s1, on);
  let toTip = abs(along - tipAt) / max(s1 - s0, 1e-3);
  let w = R * mix(0.321, 0.219, toTip);
  let toBat = p.q - up * along;
  let batSd = length(toBat) - w;
  let side = vec2f(-up.y, up.x);
  let across = clamp(dot(toBat, side) / w, -1.0, 1.0);
  let bn = normalize(vec3f(side * across, sqrt(max(1.0 - across * across, 0.05))));
  let grain = 0.9 + 0.1 * hash21(vec2f(floor(dot(p.q, side) / (0.5 * p.scale)), 3.0));
  var bat = litStudioMetal(vec3f(0.79, 0.78, 0.75) * grain, bn, max(T.metal.a, 0.28), 1.0, amb, 0.6 * select(1.0, 1.6, T.capOptics.w > 0.5));
  // The polished ball at the free end.
  let ball = 1.0 - smoothstep(w * 0.35, w * 0.7, length(p.q - up * (tipAt - select(-0.5, 0.5, on) * w)));
  bat *= 0.34 + 0.23 * cos(across * 5.6 + 1.0) + 0.27 * smoothstep(0.48, 0.93, abs(across));
  let tip = (p.q - up * tipAt) / w;
  let roundEnd = 1.0 - smoothstep(0.68, 1.0, length(tip));
  let polish = exp(-9.0 * dot(tip + vec2f(0.4, 0.45), tip + vec2f(0.4, 0.45)));
  bat = mix(bat, vec3f(0.085 + 0.88 * polish + 0.17 * tip.y * tip.y), roundEnd);
  if (batSd < 0.5) {
    // Limit the reflection by the strip of polished metal exposed above
    // the collar. Retain the hue of bright lights without clipping white.
    let incident = envSpec(p.px, bn, 0.18, R * 1.45, amb);
    let reflected = incident / (1.0 + hwLuma(incident) * F.exposure);
    bat += reflected * schlick(vec3f(0.79, 0.78, 0.75), bn.z) * (0.16 + 0.34 * abs(across));
  }
  bat += vec3f(ball * 0.68 * keyLevel(amb));
  // The bat's shadow falls on the well below it.
  let shadowSd = length(p.q - vec2f(0.0, 0.18 * R) - up * clamp(dot(p.q - vec2f(0.0, 0.18 * R), up), s0, s1)) - w;
  wellCol *= 1.0 - 0.6 * exp(-max(shadowSd, 0.0) / (2.0 * p.scale));
  col = mix(col, wellCol, well);
  let batCov = coverage(batSd);
  col = mix(col, bat, batCov);
  o.col = col;
  o.cov = max(coverage(max(flat, rho - R)), batCov);
  // ON: the emerald bezel's halo on the plate round the collar.
  o.glow = EMERALD * (RING_GAIN * 0.12 / max(F.exposure, 1e-3)) * exp(-max(rho - R, 0.0) / (2.1 * p.scale)) * (1.0 - smoothstep(3.0, 7.0, (rho - R) / p.scale)) * select(0.0, 1.0, on);
  o.shade = dropShadow(flat - 0.13 * R, p.scale * 2.2, 0.55);
  return o;
}

fn shadeFader(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let vertical = p.b.y > p.b.x || (p.flags & 4u) != 0u;
  // Work in a frame where the travel runs along +x.
  let q = select(p.q, vec2f(-p.q.y, p.q.x), vertical);
  let b = select(p.b, p.b.yx, vertical);
  let longThrow = vertical && b.x > 50.0 * p.scale;
  let slot = vec2f(b.x, max(b.y * 0.22, select(1.5, 3.6, longThrow) * p.scale));
  let sd = sdShape(q, slot, slot.y, 0.0);
  let g = sdGrad(q, slot, slot.y, 0.0);
  // Black acrylic behind the individual diffusers keeps the unlit
  // stops readable even when the enclosure is white ceramic.
  var col = min(vec3f(0.025), shadeSocket(p, sd, select(g, vec2f(g.y, -g.x), vertical), amb, 0.0) * 0.6);
  let carriage = select(10.0 * p.scale, min(b.x * 0.35, 29.0 * p.scale), longThrow);
  let capB = vec2f(max(b.y * 0.42, carriage), max(b.y, select(8.0, 14.5, vertical) * p.scale));
  // Match the native range's centre travel. The carriage never extends
  // past either end of the slot at minimum or maximum.
  let pos = (2.0 * p.value - 1.0) * max(b.x - capB.x, 0.0);
  let count = max(1.0, round(2.0 * b.x / (14.0 * p.scale)));
  let segment = fract((q.x / b.x + 1.0) * 0.5 * count);
  let diffuser = smoothstep(0.04, 0.10, min(segment, 1.0 - segment));
  let fill = step(q.x, pos) * (1.0 - smoothstep(0.0, slot.y, abs(q.y)));
  col += ledColor(p.color, p.flags, p.px) * max(p.led, select(0.6, 0.0, longThrow)) * fill * diffuser * 0.9;
  // The carriage cap.
  let tq = q - vec2f(pos, 0.0);
  let tsd = sdShape(tq, capB, 2.0 * p.scale, 0.0);
  let tg = sdGrad(tq, capB, 2.0 * p.scale, 0.0);
  let tn = bevelNormal(tg, tsd, 2.5 * p.scale, 2.0);
  let tn2 = select(tn, vec3f(tn.y, -tn.x, tn.z), vertical);
  var thumb = litMetal(vec3f(0.76, 0.78, 0.8), tn2, T.metal.a, 1.0, p.px, p.depth + 10.0 * p.scale, amb, 0.4);
  let ribs = select(0.63 + 0.37 * cos(tq.x * 2.4 / p.scale), 1.0, longThrow);
  thumb *= ribs * (0.86 + 0.34 * cos(tq.x / capB.x * 4.0)) * (1.0 - 0.85 * step(abs(tq.x), 0.9 * p.scale));
  if (longThrow) {
    // Two brushed flats slope away from a recessed centre cut.
    let at = abs(tq.x / capB.x);
    let edge = smoothstep(0.71, 0.84, at) * (1.0 - smoothstep(0.84, 1.0, at));
    let centre = 1.0 - smoothstep(0.06, 0.11, at);
    let knurl = cos(tq.x * 1.63 / p.scale) * (1.0 - smoothstep(0.28, 0.64, at));
    thumb = thumb * (0.76 + 0.16 * knurl) + vec3f(0.26 * edge + 0.052 * at) * keyLevel(amb);
    thumb *= 1.0 - 0.90 * centre;
  }
  let tc = coverage(tsd);
  opticalOffset = -tn2.xy * tc * 0.32;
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
  // A knurled metal barrel turns in a recessed slot. The ends curve
  // away from the viewer, exposing the dark well above and below.
  let barrel = vec2f(b.x * 0.78, max(0.5, b.y * 0.78));
  let d = sdShape(q, barrel, min(2.0 * p.scale, barrel.y), 0.0);
  let across = clamp(q.y / barrel.y, -1.0, 1.0);
  let end = clamp(q.x / barrel.x, -1.0, 1.0);
  let phase = (q.x / (3.4 * p.scale) + p.value * 39.5) * 6.2831853;
  let ridge = sin(phase);
  let up = sqrt(max(0.001, 1.0 - end * end));
  let nl = normalize(vec3f(end + ridge * 0.29, across * 0.6, up));
  let n = select(nl, vec3f(nl.y, -nl.x, nl.z), vertical);
  let light = litMetal(vec3f(0.63, 0.64, 0.65), n, max(0.26, T.metal.a), 1.0, p.px, 15.0 * p.scale, amb, 0.45);
  let ao = (0.15 + 0.63 * up) * (1.0 - 0.56 * across * across)
    * (0.67 + 0.46 * cos(3.3 * end - 1.14)) * (1.0 - 0.7 * smoothstep(0.86, 1.0, abs(end)));
  let well = vec3f(0.008) * (0.4 + 0.6 * smoothstep(0.0, 2.0 * p.scale, -sd));
  o.col = mix(well, light * ao * (0.62 + 0.38 * cos(phase)), coverage(d));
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
  // A softbox reflected in the curved clear coat. Matte finishes scatter the strip away.
  let band = dot(p.q / p.b, vec2f(0.47, 1.0)) + 0.22;
  col += vec3f(coat * keyLevel(amb) * 0.16 * (1.0 - smoothstep(-0.02, rough, band)) * smoothstep(-1.0, -0.04, band));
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
  let smoke = vec3f(0.022, 0.026, 0.030);
  let tint = mix(vec3f(0.4), p.color.rgb, p.color.a);
  let primary = (p.flags & PRIMARY) != 0u;
  let reflection = envSpec(p.px, n, 0.18, p.depth * 4.0, amb) * schlick(vec3f(0.04), n.z);
  let drive = max(p.press, p.led);
  // Spread the scene across the frosted back, retaining a sharp polished
  // lip. Compress highlights so a sunlit wall never erases a white legend.
  let diffuse = mix(pyrAt(p.px, 2.3), frost.col, 0.30 + 0.70 * edge);
  let scatter = diffuse / (1.0 + 1.65 * hwLuma(diffuse) * F.exposure);
  let opal = (p.flags & 16384u) != 0u;
  let backing = select(smoke, T.plate.rgb * keyLight(n, amb), opal);
  let base = mix(scatter, backing, select(0.55, 0.75, opal));
  let body = select(base, base * 0.26 + tint * 0.74, primary);
  // A narrow polish on the outside of the bevel catches the overhead light.
  // The coloured guide sits under the heel, not across the white engraving.
  let lip = 1.0 - smoothstep(0.45, 1.15, -sd / p.scale);
  let polish = lip * (0.32 - 0.11 * g.y) + 0.025 * edge;
  let heel = smoothstep(-0.18, 1.0, p.q.y / max(p.b.y, 1.0));
  let edgeLight = p.color.a * (0.006 + 0.085 * heel + 0.16 * lip);
  let col = body + reflection + tint * (edgeLight + drive * (0.23 + 0.48 * edge))
    + vec3f(polish * (1.0 + drive));
  let halo = tint * edge * (select(0.0, 0.09, primary) + drive * 0.25);
  return Shaded(col, coverage(sd), halo * (1.0 - smoothstep(0.0, p.depth * 1.8, sd)), dropShadow(sd, p.depth, 0.28));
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
  // A cut rim separates the smoked readout from its surrounding plate.
  let seat = smoothstep(0.5, 1.4, -sd / p.scale);
  let edge = (1.0 - smoothstep(0.0, 0.62, abs(sd / p.scale + 0.5))) * max(g.y, 0.0);
  let col = (behind * (0.5 + 0.5 * top) + envSpec(p.px, n, 0.05, p.depth + 8.0 * p.scale, amb) * fr * 0.6)
    * mix(0.18, 1.0, seat) + vec3f(0.075 * edge * keyLevel(amb));
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}

fn primitive(i: VOut) -> Prim {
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
  p.emitterY = i.state.w;
  p.scale = max(i.state.z, 0.5);
  p.color = i.color;
  p.flags = i.info.y;
  p.finish = i.info.z;
  return p;
}

fn control(i: VOut, p: Prim) -> Shaded {
  let amb = i.amb;
  var s: Shaded;
  if (BAKE) {
    switch i.info.x {
      case ${K.fader}u: { s = shadeFader(p, amb); }
      case ${K.aperture}u: { s = shadeAperture(p, amb); }
      default: { s.col = vec3f(0.0); s.cov = 0.0; s.glow = vec3f(0.0); s.shade = 0.0; }
    }
    return s;
  }
  switch i.info.x {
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
  return s;
}

fn finishNoGlow(i: VOut, s: Shaded) -> vec4f {
  let inClip = step(i.clip.x, i.px.x) * step(i.px.x, i.clip.z) * step(i.clip.y, i.px.y) * step(i.px.y, i.clip.w);
  let cov = clamp(s.cov, 0.0, 1.0) * inClip;
  let shade = clamp(s.shade, 0.0, 1.0) * inClip * (1.0 - cov);
  var surface = vec3f(0.0);
  if (cov > 0.0) {
    surface = displayColor(max(s.col, vec3f(0.0)) * max(F.exposure, 1e-4));
  }
  return vec4f(surface * cov, cov + shade);
}

fn finishSurface(i: VOut, s: Shaded) -> vec4f {
  let inClip = step(i.clip.x, i.px.x) * step(i.px.x, i.clip.z) * step(i.clip.y, i.px.y) * step(i.px.y, i.clip.w);
  let cov = clamp(s.cov, 0.0, 1.0) * inClip;
  let shade = clamp(s.shade, 0.0, 1.0) * inClip * (1.0 - cov);
  let e = max(F.exposure, 1e-4);
  var surface = vec3f(0.0);
  if (cov > 0.0) {
    surface = displayColor(max(s.col, vec3f(0.0)) * e);
  }
  var glow = vec3f(0.0);
  if (cov < 1.0 && any(s.glow > vec3f(0.0))) {
    let zero = displayColor(vec3f(0.0));
    glow = max(displayColor(max(s.glow, vec3f(0.0)) * e) - zero, vec3f(0.0)) * inClip * (1.0 - cov);
  }
  // Premultiplied: the surface replaces what is behind by its cover, the shadow darkens, the bounce adds.
  return vec4f(surface * cov + glow, cov + shade);
}

struct Baked {
  @location(0) surface: vec4f,
  @location(1) optics: vec4f,
};

fn layers(surface: vec4f, coverageWeight: f32) -> Baked {
  let a = surface.a;
  let weight = min(a, coverageWeight);
  // The zero slope lies exactly on byte 128. Rounding 0.5 to 128
  // would otherwise shift every ray on a flat face by a fraction of a pixel.
  return Baked(surface, vec4f((128.0 / 255.0) * a + opticalOffset * (0.249 * weight), transmissionWeight * weight, a));
}

${MATERIALS.map((name, n) => {
    const shade = ['shadePanel(p, i.amb)', 'shadeCavity(p, i.amb)', 'shadeKeycap(p, i.amb)',
      `shadeLed(p, i.amb, i.info.x == ${K.pinholeLed}u)`, 'control(i, p)'][n]
    const fin = n <= 1 ? 'finishNoGlow' : 'finishSurface'
    const bakeFin = n <= 1 || n === 4 ? 'finishNoGlow' : 'finishSurface'
    return `
@fragment fn fs${name}(i: VOut) -> @location(0) vec4f {
  let p = primitive(i);
  return ${fin}(i, ${shade});
}
@fragment fn bake${name}(i: VOut) -> Baked {
  let p = primitive(i);
  let s = ${shade};
  return layers(${bakeFin}(i, s), s.cov);
}`
  }).join('\n')}

@vertex fn vsCover(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(v & 1u), f32(v >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}

@fragment fn wipe() -> Baked {
  return Baked(vec4f(0.0), vec4f(0.0));
}

// Conservative opaque-interior depth prepass for hw-ui-bake: writes the
// topmost guaranteed cov == 1 layer index so hardware Early-Z/HiZ rejects
// occluded panel and cavity pixels before shading begins.
@vertex fn vsOcclude(@builtin(vertex_index) vi: u32, p: PrimIn) -> @builtin(position) vec4f {
  let kind = p.info.x;
  let flags = p.info.y;
  let scale = max(p.state.z, 0.5);
  var ok = false;
  var insetX = max(p.shape.x, p.shape.y * 0.5) + 1.5;
  var insetY = insetX;
  // Unchamfered rounded rectangles keep sd <= -1.5 across the wider inscribed strip
  // (radius inset along the long axis, 1.5 px along the short axis), maximising HiZ rejection.
  if (p.shape.y <= 0.0) {
    let rIn = max(p.shape.x, 1.5) + 0.5;
    if (p.rect.z >= p.rect.w) { insetX = rIn; insetY = 1.5; }
    else { insetX = 1.5; insetY = rIn; }
  }
  if (kind == ${K.keycap}u || kind == ${K.aperture}u) {
    ok = true;
  } else if (kind == ${K.cavity}u) {
    if ((flags & 2048u) == 0u) {
      ok = true;
      if ((flags & 64u) != 0u) {
        let m = 32.5 * scale;
        if (p.shape.y <= 0.0) {
          insetX = max(insetX, select(p.shape.x, m, m >= p.shape.x));
          insetY = max(insetY, m);
        } else {
          insetX = max(insetX, m + p.shape.y * 0.5);
          insetY = insetX;
        }
      }
    }
  } else if (kind == ${K.panel}u) {
    if ((flags & (32u | 1024u | 4096u)) == 0u) { ok = true; }
  }
  let lo = max(p.rect.xy + vec2f(insetX, insetY), ceil(p.clip.xy) + vec2f(1.0));
  let hi = min(p.rect.xy + p.rect.zw - vec2f(insetX, insetY), floor(p.clip.zw) - vec2f(1.0));
  if (!ok || hi.x <= lo.x || hi.y <= lo.y) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u));
  let px = lo + corner * (hi - lo);
  let z = f32(p.info.w + 1u) / 2048.0;
  return vec4f(px.x * F.invTarget.x * 2.0 - 1.0, 1.0 - px.y * F.invTarget.y * 2.0, z, 1.0);
}

@fragment fn fsOcclude() -> Baked {
  return Baked(vec4f(0.0), vec4f(0.0));
}

fn shadeRetained(id: vec2u, surface: vec4f, diffuseLight: vec3f) -> vec4f {
  var rgb = surface.rgb;
  let optics = textureLoad(incident, id, 0);
  // Signed offsets span two wall thicknesses, premultiplied by coverage.
  let dir = (optics.xy - (128.0 / 255.0) * optics.ww) / 0.249;
  let slope = saturate(dot(dir, dir) * 8.0);
  if (optics.z > 0.0 || slope > 0.025) {
    let px = vec2f(id) + 0.5;
    let offset = dir * (28.0 * F.scale);
    var light = vec3f(0.0);
    if (optics.z > 0.0) {
      let energy = hwLuma(diffuseLight);
      // Strong daylight displaces the studio fill on the translucent
      // backing. The opaque legends, board, lamps and screws keep theirs.
      let sunlight = smoothstep(STUDIO_AMB, 0.34, energy * F.live.x);
      rgb *= 1.0 - 0.24 * sunlight * optics.z * (1.0 - slope);
      light = diffuseLight * (optics.z / (F.live.y + energy)) * (vec3f(0.038) + 0.24 * T.plate.rgb);
    }
    if (slope > 0.025) {
      let r = max(sceneAt(px - offset * 2.0), vec3f(0.0));
      light += r * (slope * 0.12 / (F.live.y + hwLuma(r)));
    }
    // Approximate linear mixing on the display-referred studio layer.
    rgb = sqrt(rgb * rgb + light * surface.a * (surface.a - min(rgb, vec3f(surface.a))));
  }
  return vec4f(rgb, surface.a);
}

// Main-swapchain retained composite (#1493): blends baked HUD plates straight into the
// primary swapchain over scissored cover boxes, avoiding a second full-screen WebGPU canvas.
@fragment fn fsCover(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let id = vec2u(pos.xy);
  let dims = textureDimensions(boardMap);
  if (any(id >= dims)) { return vec4f(0.0); }
  let surface = textureLoad(boardMap, id, 0);
  if (surface.a <= 0.0) { return surface; }
  let optics = textureLoad(incident, id, 0);
  var rgb = surface.rgb;
  let dir = (optics.xy - (128.0 / 255.0) * optics.ww) / 0.249;
  let slope = saturate(dot(dir, dir) * 8.0);
  if (optics.z > 0.0 || slope > 0.025) {
    var light = vec3f(0.0);
    if (optics.z > 0.0) {
      // Continuous half-pixel-offset bilinear probe averages a 2x2 HDR block smoothly
      // without 8x8 block snapping or double full-res fetches.
      let diffuseLight = max(sceneAt(pos.xy + vec2f(0.5, 0.5)), vec3f(0.0));
      let energy = hwLuma(diffuseLight);
      let sunlight = smoothstep(STUDIO_AMB, 0.34, energy * F.live.x);
      rgb *= 1.0 - 0.24 * sunlight * optics.z * (1.0 - slope);
      light = diffuseLight * (optics.z / (F.live.y + energy)) * (vec3f(0.038) + 0.24 * T.plate.rgb);
    }
    if (slope > 0.025) {
      let px = vec2f(id) + 0.5;
      let offset = dir * (28.0 * F.scale);
      let r = max(sceneAt(px - offset * 2.0), vec3f(0.0));
      light += r * (slope * 0.12 / (F.live.y + hwLuma(r)));
    }
    rgb = sqrt(rgb * rgb + light * surface.a * (surface.a - min(rgb, vec3f(surface.a))));
  }
  return vec4f(rgb, surface.a);
}

// Bindings 5/6 are the two retained textures here. Work directly in
// native pixels so a lit groove and a thin shoulder stay registered.
@group(0) @binding(7) var outputImage: texture_storage_2d<${output}, write>;

// One group covers four 16 px squares. Their shared corners need nine
// probes instead of sixteen. Keep the original sample lattice, including
// on the boundary with the next group and at a partial screen edge.
var<workgroup> diffuse: array<vec3f, 9>;

fn resolvePixel(id: vec2u, uv: vec2f, first: u32) {
  if (any(id >= textureDimensions(outputImage))) { return; }
  let surface = textureLoad(boardMap, id, 0);
  var rgb = surface.rgb;
  if (surface.a > 0.0) {
    let t = mix(mix(diffuse[first], diffuse[first + 1u], uv.x), mix(diffuse[first + 3u], diffuse[first + 4u], uv.x), uv.y);
    let outColor = shadeRetained(id, surface, t);
    rgb = outColor.rgb;
  }
  textureStore(outputImage, id, vec4f(rgb, surface.a));
}

fn coversTile(bounds: vec4f, at: vec2f) -> bool {
  return all(at >= bounds.xy) && all(at < bounds.zw);
}

fn clearPixel(id: vec2u) {
  if (all(id < textureDimensions(outputImage))) {
    textureStore(outputImage, id, vec4f(0.0));
  }
}

@compute @workgroup_size(${PROBE_STEP}, ${PROBE_STEP})
fn resolveCover(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u,
                @builtin(local_invocation_index) lane: u32) {
  let origin = group.xy * ${COVER_TILE}u;
  let id = origin + local.xy;
  let dx = vec2u(${PROBE_STEP}u, 0u);
  let dy = dx.yx;
  // Every lane takes the same path before the barrier. On a reused
  // target we must still erase any panel that occupied the tile.
  let cell = vec2f(group.xy);
  if (!coversTile(F.coverLeft, cell) && !coversTile(F.coverRight, cell)) {
    clearPixel(id);
    clearPixel(id + dx);
    clearPixel(id + dy);
    clearPixel(id + dx + dy);
    return;
  }
  let tile = ${f(PROBE_STEP)};
  if (lane < 9u) {
    let corner = vec2f(origin) + vec2f(f32(lane % 3u), f32(lane / 3u)) * tile;
    let s = ${f(PROBE_STEP * 0.25)};
    let value = (sceneAt(corner + vec2f(-s, -s)) + sceneAt(corner + vec2f(s, s)) + sceneAt(corner + vec2f(-s, s)) + sceneAt(corner + vec2f(s, -s))) * 0.25;
    diffuse[lane] = max(value, vec3f(0.0));
  }
  workgroupBarrier();
  let uv = (vec2f(local.xy) + 0.5) / tile;
  resolvePixel(id, uv, 0u);
  resolvePixel(id + dx, uv, 1u);
  resolvePixel(id + dy, uv, 3u);
  resolvePixel(id + dx + dy, uv, 4u);
}
`
}
