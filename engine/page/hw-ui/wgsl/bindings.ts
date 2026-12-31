import { HW_FLAG, HW_KIND as K } from '../primitives.ts'
import { CENTER_THICKNESS, LED_GAIN, WALL_THICKNESS } from '../theme.ts'
import { CHASSIS, WHEEL_MARGIN } from '../wheel-shape.ts'
import { floatLiteral } from './float.ts'

// Shared uniforms, textures and instanced quad vertex stage.
export const BINDINGS_WGSL = /* wgsl */ `
override TRANSLUCENT: bool = false;
override BAKE: bool = false;

const LED_GAIN = ${floatLiteral(LED_GAIN)};
const PRIMARY = ${HW_FLAG.primary}u;
const GUIDED = ${HW_FLAG.emitter}u;
const UPRIGHT = ${HW_FLAG.upright}u;
const RINGED = ${HW_FLAG.ring}u;
const RACK = ${HW_FLAG.rack}u;
const GLASS = ${HW_FLAG.glass}u;
const LOW_KEY = ${HW_FLAG.low}u;
const LAMP_TINT = ${HW_FLAG.lampTint}u;
const HOVER = ${HW_FLAG.hover}u;
const DISABLED = ${HW_FLAG.disabled}u;
const SLOT = ${HW_FLAG.slot}u;
const CENTER_T = ${floatLiteral(CENTER_THICKNESS)};
const WALL_T = ${floatLiteral(WALL_THICKNESS)};
const VIEW_IN = vec3f(0.0, 0.0, -1.0);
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
  key: vec4f,        // toward the one light (key-light.ts), w: one over how far it leans from straight above
  keyHalf: vec4f,    // the half vector between it and the viewer
  coverLeft: vec4f,  // inclusive first tile, exclusive end tile
  coverRight: vec4f,
};

struct Theme {
  plate: vec4f,      // rgb plate or thin resin (linear), a = translucency
  optics: vec4f,     // ior, roughness, centre thickness, wall thickness
  sigma: vec4f,      // Beer-Lambert per reference thickness, a = PCB on
  trace: vec4f,      // PCB copper, a = brass standoffs on
  cheek: vec4f,      // side cheek / thick wall, a = moving parts are gunmetal
  metal: vec4f,      // F0 of the finish, a = roughness
  cap: vec4f,        // cap face, a = translucency
  capOptics: vec4f,  // roughness, rise px, ior, brushed finish
  primary: vec4f,    // primary cap, a = translucency
  led: vec4f,        // rgb HDR LED, a = mode (0 off, 1 steady, 2 spectrum)
  led2: vec4f,       // spectrum second hue, a = wall bounce
  capSigma: vec4f,   // cap Beer-Lambert, a = glaze clear coat
  lens: vec4f,       // the LED's own colour with no power on it, a = how hard the case drives it
};

@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var<uniform> T: Theme;
@group(0) @binding(2) var scene: texture_2d<f32>;
@group(0) @binding(3) var pyr: texture_2d<f32>;
@group(0) @binding(4) var lin: sampler;
@group(0) @binding(5) var boardMap: texture_2d<f32>;
@group(0) @binding(6) var incident: texture_2d<f32>;

// The light the hardware is lit by. It turns with the sun, so it is the frame's (key-light.ts).
fn keyN() -> vec3f { return F.key.xyz; }
fn keyHalf() -> vec3f { return F.keyHalf.xyz; }
fn keyXy() -> vec2f { return F.key.xy * F.key.w; }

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
    case ${K.wheel}u: { m = short * ${floatLiteral(WHEEL_MARGIN / CHASSIS)}; }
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
`
