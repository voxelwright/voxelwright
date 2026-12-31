import { HW_KIND as K, WHEEL_EMPTY_SHIFT } from '../primitives.ts'
import * as S from '../wheel-shape.ts'
import { floatLiteral as f } from './float.ts'

// The weapon wheel (#2407, #2414): a machined octagon with eight panes of glass and a display let into it. The street
// behind is bent by each pane, frosted, and tinted; its brightest lights bloom in the glass. The page's silhouettes and
// names lie over it, so what a pane passes is held under a level where white still reads.
export const WHEEL_WGSL = /* wgsl */ `
const W_SIN = ${Math.sin(Math.PI / S.WHEEL_BAYS)};
const W_COS = ${Math.cos(Math.PI / S.WHEEL_BAYS)};
const W_TAN = ${Math.tan(Math.PI / S.WHEEL_BAYS)};
/** How far out a pane's middle is, and the most of the display's white it passes behind a name, and beside it. */
const W_PANE = ${f((S.INNER + S.OUTER) / 2)};
const W_NAME_CAP = 0.115;
const W_PANE_CAP = 0.30;
/** The same for the display in the middle: behind what it says, and beside it. */
const W_READ_CAP = 0.045;
const W_HUB_CAP = 0.11;

fn octagon(q: vec2f, apothem: f32) -> f32 {
  let a = abs(q);
  return max(max(a.x, a.y), (a.x + a.y) * 0.70710678) - apothem;
}

/** The pyramid at one whole level through a B-spline: four taps, and no grid of texels in the frost. */
fn frostAt(px: vec2f, lod: f32) -> vec3f {
  let level = clamp(round(lod), 0.0, F.lods - 1.0);
  let size = vec2f(textureDimensions(pyr, i32(level)));
  let at = clamp(px * F.invTarget, vec2f(0.0), vec2f(1.0)) * size - 0.5;
  let cell = floor(at);
  let t = at - cell;
  let s = 1.0 - t;
  let w0 = s * s * s / 6.0;
  let w1 = (4.0 - 6.0 * t * t + 3.0 * t * t * t) / 6.0;
  let w3 = t * t * t / 6.0;
  let g0 = w0 + w1;
  let g1 = 1.0 - g0;
  let lo = (cell - 0.5 + w1 / g0) / size;
  let hi = (cell + 1.5 + w3 / g1) / size;
  return (textureSampleLevel(pyr, lin, lo, level).rgb * g0.x + textureSampleLevel(pyr, lin, vec2f(hi.x, lo.y), level).rgb * g1.x) * g0.y
       + (textureSampleLevel(pyr, lin, vec2f(lo.x, hi.y), level).rgb * g0.x + textureSampleLevel(pyr, lin, hi, level).rgb * g1.x) * g1.y;
}

/** Where the ray through a surface of normal n lands, thick px behind it. */
fn bent(n: vec3f, ior: f32, thick: f32) -> vec2f {
  let t = refract(VIEW_IN, n, 1.0 / ior);
  return t.xy / max(-t.z, 0.3) * thick;
}

/** Light brought under a level softly, its hue kept. */
fn under(c: vec3f, cap: f32) -> vec3f {
  let l = max(hwLuma(c), 1e-5);
  return c * (cap * (1.0 - exp(-l / cap)) / l);
}

/** The light above the display's white, spread through the glass. */
fn bloomAt(px: vec2f, white: f32) -> vec3f {
  return max(pyrAt(px, 3.0) - vec3f(white), vec3f(0.0)) * 0.30;
}

/** One screw: a seat, a domed head and a hex socket. at is from its middle, in the wheel's units. */
fn wheelScrew(under_: vec3f, at: vec2f, resin: bool, amb: vec3f) -> vec3f {
  let r = length(at);
  let n = normalize(vec3f(at * 0.42 * smoothstep(0.7, 1.9, r), 1.0));
  let metal = select(T.metal.rgb * 0.30, T.metal.rgb * vec3f(0.96, 0.80, 0.52), resin);
  let head = litStudioMetal(metal, n, max(T.metal.a, 0.24), 1.0, amb, 0.42);
  let a = abs(at);
  let hex = max(a.x, a.x * 0.5 + a.y * 0.8660254) - 0.86;
  let socket = mix(0.16, 1.0, smoothstep(-0.18, 0.18, hex));
  let seat = under_ * mix(0.30, 1.0, smoothstep(1.9, 2.6, r));
  return mix(head * socket, seat, smoothstep(1.62, 1.95, r));
}

fn shadeWheel(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let unit = min(p.b.x, p.b.y) / ${f(S.CHASSIS)};
  let q = p.q / unit;
  let white = 1.0 / max(F.exposure, 1e-3);
  let key = keyLevel(amb);
  let toKey = keyXy();
  let hue = fullHue(p.color.rgb);
  let resin = T.plate.a > 0.5;

  // Its bay: the first at the top, then clockwise.
  let turn = round(atan2(q.x, -q.y) * ${S.WHEEL_BAYS / (2 * Math.PI)});
  let bay = u32(i32(turn) + ${S.WHEEL_BAYS}) % ${S.WHEEL_BAYS}u;
  let a = turn * ${(2 * Math.PI) / S.WHEEL_BAYS};
  let axis = vec2f(sin(a), -cos(a));
  let right = vec2f(-axis.y, axis.x);
  let v = dot(q, axis);
  let u = dot(q, right);
  let side = select(-1.0, 1.0, u >= 0.0);
  let lit = u32(round(p.value * ${f(S.WHEEL_BAYS)})) == bay + 1u;
  let held = u32(round(p.emitterY * ${f(S.WHEEL_BAYS)})) == bay + 1u;
  let empty = ((p.flags >> (${WHEEL_EMPTY_SHIFT}u + bay)) & 1u) != 0u;
  let power = select(0.0, 1.0, lit);

  // Distances, all negative inside: the chassis, the pane, the lamp's channel, the hub.
  let outer = v - ${f(S.CHASSIS)};
  let along = v - W_PANE;
  let face = vec2f(abs(along) - ${f((S.OUTER - S.INNER) / 2)}, abs(u) * W_COS - v * W_SIN + ${f(S.SEAM)}) + vec2f(${f(S.ROUND)});
  let corner = max(face, vec2f(0.0));
  let pane = length(corner) + min(max(face.x, face.y), 0.0) - ${f(S.ROUND)};
  let endN = axis * sign(along);
  let sideN = right * (side * W_COS) - axis * W_SIN;
  let round_ = endN * corner.x + sideN * corner.y;
  let g = select(select(sideN, endN, face.x > face.y), round_ / max(length(round_), 1e-4), min(face.x, face.y) > 0.0);
  let channel = length(vec2f(max(abs(u) - ${f(S.LED)}, 0.0), v - ${f(S.GROOVE)}));
  let joint = v * W_SIN - abs(u) * W_COS;
  let hub = v - ${f(S.GLASS)};

  if (outer * unit > 0.6) {
    // Nothing but its shadow, away from the light, and what the lit LED throws past the rim.
    // (Both are gone by the edge of the quad.)
    let ends = 1.0 - smoothstep(4.0, ${f(S.WHEEL_MARGIN)} - 1.0, max(abs(q.x), abs(q.y)) - ${f(S.CHASSIS)});
    o.shade = dropShadow(octagon(q + toKey * 4.0, ${f(S.CHASSIS)}) * unit, 7.0 * unit, 0.55) * ends;
    let beam = power * exp(-max(channel - ${f(S.CHANNEL)}, 0.0) / 3.4) * ends;
    o.glow = hue * (white * 0.20 * beam);
    return o;
  }

  var col = vec3f(0.0);
  if (pane < 1.0 / unit || hub < 1.0 / unit) {
    // ---- glass ----
    let isHub = hub < 1.0 / unit;
    let depth = max(-select(pane, hub, isHub), 0.0);
    let edgeN = select(g, axis, isHub);
    let middle = select(q - axis * W_PANE, q * 0.6, isHub);
    // A thick pane, its edge ground to a broad curve and its face a shallow lens: the street jumps at the edge and is
    // drawn larger inside, so what moves behind it moves by its own measure.
    let ground = 1.0 - clamp(depth / select(7.0, 3.0, isHub), 0.0, 1.0);
    let steep = ground * ground;
    let n = normalize(vec3f(edgeN * steep * 1.25, 1.0));
    let off = (bent(n, T.optics.x, 30.0) - middle * 0.24) * unit;
    let at = p.px + off;
    let soft = log2(max(unit, 0.5) * 1.1);
    var street = frostAt(at, soft);
    if (steep > 0.02 && !isHub) {
      // The curve is polished: the street is sharper in it, and its colours part a little.
      let part = off * 0.07;
      let crisp = vec3f(pyrAt(at + part, soft - 1.6).r, pyrAt(at, soft - 1.6).g, pyrAt(at - part, soft - 1.6).b);
      street = mix(street, crisp, smoothstep(0.02, 0.35, steep) * 0.85);
    }
    street += bloomAt(at, white);

    // Smoked in a solid chassis, the chassis's own resin in a clear one.
    var tint = vec3f(0.105, 0.108, 0.114);
    var body = vec3f(0.011, 0.0115, 0.013) * key;
    if (resin) {
      tint = exp(-T.sigma.rgb * 0.82) * 0.62;
      body = T.plate.rgb * (0.085 * key);
    }
    var name = 0.0;
    if (isHub) {
      // Smoked, whatever the chassis: the street is there behind it, darker than in the bays.
      tint = vec3f(0.120, 0.122, 0.128);
      body = vec3f(0.0045) * key;
      let read = abs(q - vec2f(0.0, -1.0)) - vec2f(20.0, 24.0);
      name = 1.0 - smoothstep(0.0, 11.0, length(max(read, vec2f(0.0))));
    } else {
      // Where the page writes, in the screen's own frame: the silhouette, and the name under it.
      let words = select(vec2f(0.0, ${f(S.UPRIGHT_WORDS)}), vec2f(${f(S.CORNER_WORDS[0])}, ${f(S.CORNER_WORDS[1])}), (bay & 1u) == 1u) * round(axis * 1.2);
      let word = abs(q - axis * W_PANE - words - vec2f(0.0, 4.0)) - vec2f(17.5, 10.0);
      name = 1.0 - smoothstep(0.0, 9.0, length(max(word, vec2f(0.0))));
    }
    if (empty && !isHub) { tint *= 0.22; body *= 0.4; }
    var glow = vec3f(0.0);
    if (lit && !isHub) {
      // (Its own light drowns most of the street.)
      tint *= 0.45;
      // Light let in at the walls: strongest under its lamp, gone by the middle.
      glow = hue * (0.06 + 0.46 * exp(-depth / 4.6) + 0.20 * exp(-max(${f(S.OUTER)} - v, 0.0) / 13.0));
    }
    let cap = select(mix(W_PANE_CAP, W_NAME_CAP, name), mix(W_HUB_CAP, W_READ_CAP, name), isHub);
    col = under((street * tint + body) * F.exposure + glow, cap) * white;

    // The frame stands over the glass: its shadow lies along the walls the light comes from.
    let shaded = max(dot(edgeN, toKey), 0.0) * exp(-depth / 2.6);
    col *= 1.0 - 0.62 * shaded * (1.0 - 0.8 * power);
    // The light on the ground edge, and what of it comes out of the far one.
    let bright = max(dot(edgeN, toKey), 0.0) * 0.20 + max(-dot(edgeN, toKey), 0.0) * 0.34 + 0.05;
    let hair = exp(-pow((depth - 1.15) * 1.9, 2.0));
    let rim = envSpec(p.px, n, 0.12, unit * 16.0, amb) * (schlick(vec3f(0.05), n.z) * 1.6);
    col += (vec3f(bright * hair * key * 0.42) + rim * steep) * select(1.0, 0.4, isHub);
    // A window's reflection across the face, on the light's side.
    let sheen = dot(select(middle, q, isHub), toKey);
    col += vec3f(key) * select(0.010 * smoothstep(-4.0, 14.0, sheen), 0.017 * smoothstep(2.4, 3.6, sheen) * (1.0 - 0.5 * smoothstep(4.0, 38.0, sheen)), isHub);
    if (lit && !isHub) {
      let wire = exp(-pow((depth - 0.7) * 1.25, 2.0));
      col += mix(hue, vec3f(1.0), 0.10 * wire * wire) * (white * 0.95 * wire);
    }
  }

  // ---- the chassis ----
  let solid = clamp(min(pane, hub) * unit + 0.5, 0.0, 1.0);
  if (solid > 0.0) {
    // Its faces: the chamfer at the rim, the lip round each pane, the raised ring of the hub, and the joints.
    var slope = axis * (1.05 * smoothstep(${f(S.CHAMFER - 0.35)}, ${f(S.CHAMFER + 0.35)}, v));
    let onRing = 1.0 - smoothstep(${f(S.RING - 0.2)}, ${f(S.RING + 0.2)}, v);
    let lip = (1.0 - smoothstep(1.7, 2.4, pane)) * (1.0 - onRing);
    slope -= g * (0.95 * lip);
    slope += axis * (0.9 * smoothstep(${f(S.RING - 1.5)}, ${f(S.RING - 1.0)}, v) * onRing);
    slope -= axis * (1.0 * (1.0 - smoothstep(1.3, 1.9, hub)));
    let crack = (1.0 - onRing) * (1.0 - smoothstep(0.55, 1.15, joint));
    slope += (right * (side * W_COS) - axis * W_SIN) * (0.75 * crack);
    let channelLip = 1.0 - smoothstep(0.35, 0.85, abs(channel - ${f(S.CHANNEL + 0.45)}));
    let channelN = vec2f(sign(u) * max(abs(u) - ${f(S.LED)}, 0.0), v - ${f(S.GROOVE)}) / max(channel, 0.01);
    slope -= (right * channelN.x + axis * channelN.y) * (0.7 * channelLip);
    let n = normalize(vec3f(slope, 1.0));
    var ao = mix(0.16, 1.0, smoothstep(0.10, 0.48, max(joint, onRing * 9.0)));
    ao *= mix(0.42, 1.0, smoothstep(0.0, 1.5, abs(v - ${f(S.RING + 0.5)})));
    ao *= mix(0.55, 1.0, smoothstep(0.0, 1.0, pane)) ;
    let tilt = clamp(1.0 - n.z, 0.0, 1.0);
    // Turned metal and moulded resin are lighter toward the light.
    let falloff = 1.0 + 0.0032 * dot(q, toKey);
    var frame = litDielectric(T.plate.rgb * falloff, n, 0.38, ao, p.px, 14.0 * unit, amb);
    if (resin) {
      let at = p.px + bent(n, T.optics.x, 22.0) * unit;
      let through = (frostAt(at, log2(max(unit, 0.5) * 0.8)) + bloomAt(at, white)) * exp(-T.sigma.rgb * 1.3);
      frame = under(through * F.exposure, 0.55) * (white * 0.62 * ao) + frame * 0.42;
    }
    frame += envSpec(p.px, n, 0.2, unit * 16.0, amb) * (tilt * 0.22 * ao);
    frame += vec3f(key * 0.30 * ao) * pow(max(dot(n, keyN()), 0.0), 14.0) * smoothstep(0.05, 0.2, tilt);

    if (lit) {
      // The lamp's light on the plate round it, and on the walls of its pane.
      let past = max(channel - ${f(S.CHANNEL)}, 0.0);
      frame += hue * (white * ao * (0.34 * exp(-past / 1.7) + 0.10 * exp(-past / 6.0)) * (1.0 - onRing));
      frame += hue * (white * 0.26 * exp(-max(pane, 0.0) / 0.8) * (1.0 - onRing));
    }
    let boss = vec2f((abs(u) - ${f(S.SCREW)}) * side, v - ${f(S.GROOVE - 0.4)});
    if (dot(boss, boss) < 7.5) { frame = wheelScrew(frame, right * boss.x + axis * boss.y, resin, amb); }

    // The LED in its channel. Off, its lens is still there in its own colour.
    if (channel < ${f(S.CHANNEL + 0.6)}) {
      let across = clamp(1.0 - channel / ${f(S.LENS)}, 0.0, 1.0);
      let lampN = normalize(vec3f(-(right * channelN.x + axis * channelN.y) * (across - 1.0) * 0.8, 1.0));
      let burning = select(0.0, 1.0, lit || held);
      let lamp = lampLens(hue * mix(0.42, 1.0, burning), hue, burning, smoothstep(0.0, 1.0, across), lampN, amb) * mix(0.62, 1.0, burning);
      let floor_ = T.plate.rgb * (0.05 * key) + vec3f(0.0012 * key) + hue * (white * 0.30 * burning);
      let channelCol = mix(floor_, lamp, clamp((${f(S.LENS)} - channel) * unit + 0.5, 0.0, 1.0));
      frame = mix(frame, channelCol, clamp((${f(S.CHANNEL)} - channel) * unit + 0.5, 0.0, 1.0));
    }
    col = mix(col, frame, solid);
  }
  o.col = col;
  o.cov = coverage(outer * unit);
  o.glow = vec3f(0.0);
  o.shade = 0.5;
  return o;
}

@fragment fn fsWheel(i: VOut) -> @location(0) vec4f {
  let p = primitive(i);
  if (i.info.x != ${K.wheel}u) { return vec4f(0.0); }
  return finishSurface(i, shadeWheel(p, i.amb));
}
`
