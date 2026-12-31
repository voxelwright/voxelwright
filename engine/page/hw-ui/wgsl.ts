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

import { HW_KIND as K } from './primitives.ts'
import { BINDINGS_WGSL } from './wgsl/bindings.ts'
import { SHAPES_WGSL } from './wgsl/shapes.ts'
import { LIGHTING_WGSL } from './wgsl/lighting.ts'
import { GLASS_WGSL } from './wgsl/glass.ts'
import { SURFACES_WGSL } from './wgsl/surfaces.ts'
import { WHEEL_WGSL } from './wgsl/wheel.ts'
import { PANEL_WGSL } from './wgsl/panel.ts'
import { CAVITY_WGSL } from './wgsl/cavity.ts'
import { GUIDES_WGSL } from './wgsl/guides.ts'
import { KEYCAP_WGSL } from './wgsl/keycap.ts'
import { LED_WGSL } from './wgsl/led.ts'
import { CONTROLS_WGSL } from './wgsl/controls.ts'
import { FRAGMENTS_WGSL } from './wgsl/fragments.ts'
import { COVER_WGSL } from './wgsl/cover.ts'
import { resolveWgsl } from './wgsl/resolve.ts'

export { GUIDE_PAD_LONG, GUIDE_PAD_SHORT, GUIDE_PADDING, INSERT_PAD } from './wgsl/guides.ts'
export { COVER_TILE } from './wgsl/resolve.ts'

/** A display transform for standalone use (no engine): fitted ACES, then sRGB encoding. */
export const DEFAULT_DISPLAY_WGSL = /* wgsl */ `
fn displayColor(x: vec3f) -> vec3f {
  let c = max(x, vec3f(0.0));
  let y = clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  return select(12.92 * y, 1.055 * pow(y, vec3f(1.0 / 2.4)) - 0.055, y > vec3f(0.0031308));
}
`

/** vec4s in the `Frame` uniform; the last two are the cover's (retained.ts), the two from `KEY_WORD` on the light's. */
export const FRAME_VEC4S = 9
/** Where in it the key light is written (key-light.ts `writeKey`). */
export const KEY_WORD = 20
/** vec4s in the `Down` uniform. */
export const DOWN_VEC4S = 2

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

function materialEntries(): string {
  const entries = MATERIALS.map((name, n) => {
    const shade = ['shadePanel(p, i.amb)', 'shadeCavity(p, i.amb)', 'shadeKeycap(p, i.amb)',
      `shadeLed(p, i.amb, i.info.x == ${K.pinholeLed}u)`, 'control(i, p)'][n]
    const fin = n <= 1 ? 'finishNoGlow' : 'finishSurface'
    const bakeFin = n <= 1 || n === 4 ? 'finishNoGlow' : 'finishSurface'
    return /* wgsl */ `
@fragment fn fs${name}(i: VOut) -> @location(0) vec4f {
  let p = primitive(i);
  return ${fin}(i, ${shade});
}
@fragment fn bake${name}(i: VOut) -> Baked {
  let p = primitive(i);
  let s = ${shade};
  return layers(${bakeFin}(i, s), s.cov);
}`
  })
  return `\n${entries.join('\n')}\n`
}

/** The UI program around a display transform that defines `fn displayColor(x: vec3f) -> vec3f`. */
export function uiWgsl(display: string = DEFAULT_DISPLAY_WGSL, output: 'rgba8unorm' | 'bgra8unorm' = 'rgba8unorm'): string {
  // Each section includes its own leading and trailing newline.
  return [
    display,
    BINDINGS_WGSL,
    SHAPES_WGSL,
    LIGHTING_WGSL,
    GLASS_WGSL,
    SURFACES_WGSL,
    PANEL_WGSL,
    CAVITY_WGSL,
    GUIDES_WGSL,
    KEYCAP_WGSL,
    LED_WGSL,
    CONTROLS_WGSL,
    FRAGMENTS_WGSL,
    WHEEL_WGSL,
    materialEntries(),
    COVER_WGSL,
    resolveWgsl(output),
  ].join('')
}
