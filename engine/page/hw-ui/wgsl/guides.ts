import { HW_KIND as K } from '../primitives.ts'
import { floatLiteral } from './float.ts'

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

export const GUIDES_WGSL = /* wgsl */ `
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

const GUIDE_REACH = ${floatLiteral(guideRadius)};
const GUIDE_SHAPE = vec2f(${floatLiteral(guideAxisLong)}, ${floatLiteral(guideAxis)});
const INSERT_REACH = ${floatLiteral(insertRadius)};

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
  // A key's own colour is its plastic's. Only a lamp's tint colours the light.
  o.color = select(vec4f(0.0), p.color, !primary && (flags & LAMP_TINT) != 0u);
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
`
