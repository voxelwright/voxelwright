// How the smooth pieces of a form's front are painted (#2580, house-joinery.ts): in the colours of the building's own
// scheme, with the profile, the tiles, the boards or the bricks that a piece of its material and size has. Part of the
// panel shader: `Out`, `u`, `shopHash` and `sashRoom` are its own.
import { HOUSE_ARCH, HOUSE_END, HOUSE_LEVEL, HOUSE_WINDOW } from './house-joinery.ts'

export const HOUSE_TRIM = /* wgsl */ `
// Panels are lit in the scale of the older trim, whose white is 1.55 where white paint is 0.72.
const HOUSE_LIFT = 2.15;
fn housePaint(word: f32) -> vec3f {
  let w = u32(word);
  let c = vec3f(f32(w & 255u), f32((w >> 8u) & 255u), f32(w >> 16u)) / 255.0;
  return c * c;
}
// The part of a pixel \`px\` cells wide that a line \`half\` a width either side of its middle covers, \`d\` cells from it.
fn houseLine(d: f32, half: f32, px: f32) -> f32 {
  return clamp((half + 0.5 * px - d) / max(px, 0.02), 0.0, 1.0) * min(1.0, 2.0 * half / max(px, 0.02));
}
fn houseCourse(at: f32, size: f32, px: f32) -> f32 {
  let f = fract(at);
  return smoothstep(size + px, size, min(f, 1.0 - f)) * clamp(1.4 - 2.2 * px, 0.0, 1.0);
}
// The height of an arched head over its springing, \`x\` cells from its middle. A positive rise is a half circle.
fn houseArch(x: f32, half: f32, rise: f32) -> f32 {
  let t = min(abs(x) / max(half, 0.1), 1.0);
  return select(-rise * (1.0 - t * t), rise * sqrt(1.0 - t * t), rise > 0.0);
}
fn houseTrim(i: Out, mat: f32, sun: vec3f, sky: vec3f) -> vec3f {
  let uv = i.uv;
  let size = i.uvRect.xz;
  let at = uv * size;
  let paint = housePaint(i.fade.x);
  // An eye in the street is used to the sky's blue: shaded paint keeps its own colour, as on the walls (wallLight).
  let grey = vec3f(dot(sky, vec3f(0.2126, 0.7152, 0.0722)));
  let fill = mix(sky, grey, 0.8 * u.day);
  let light = (fill + sun * 0.62) * HOUSE_LIFT;
  let px = i.curClip.w * u.tanHalf * 0.0022;
  if (mat == ${HOUSE_WINDOW}.0) { return houseWindow(i, at, size, paint, sun, sky, light, px); }
  if (mat == ${HOUSE_ARCH}.0) {
    let x = at.x - 0.5 * size.x;
    let half = i.fade.y;
    let rise = i.uvRect.w;
    let y = at.y - 0.6;
    let over = y - houseArch(x, half - 0.4, rise);
    // The head follows the curve and stops with it, and below the springing are the jambs.
    if (abs(x) < half - 0.4 && over < 0.0) { discard; }
    let d = select(length(vec2f(x, max(y, 0.0))) - half, max(over, abs(x) - half), rise < 0.0);
    if (d > 0.5 * size.x - half + 0.35) { discard; }
    let lip = smoothstep(0.0, 0.5, d + 0.4) - 0.35 * smoothstep(0.9, 1.3, d);
    return paint * light * (0.62 + 0.42 * lip);
  }
  let kind = u32(i.uvRect.y);
  let stuff = kind & 15u;
  if (mat == ${HOUSE_LEVEL}.0) {
    // Undersides see the pavement, and less of it the nearer the wall.
    if (i.norm.y > 0.0) { return paint * light * 0.96; }
    return paint * (fill * (0.34 + 0.36 * uv.y) + sun * 0.08) * HOUSE_LIFT;
  }
  var tone = 1.0;
  if (stuff == 14u) {
    // Barrel tiles down the slope, with a shadow under each course.
    let barrel = abs(fract(at.x / 2.2) - 0.5) * 2.0;
    let seen = clamp(1.5 - px, 0.0, 1.0);
    tone = mix(0.84, 0.52 + 0.62 * sqrt(max(1.0 - barrel * barrel, 0.0)), seen) * (0.80 + 0.28 * uv.y);
    tone *= 0.93 + 0.14 * shopHash(floor(at.x / 2.2) + floor(i.uvRect.w) + 3.0);
  } else if (stuff == 8u) {
    let row = at.y / 0.75;
    let across = at.x / 2.2 + 0.5 * (floor(row) - 2.0 * floor(floor(row) * 0.5));
    let joint = max(houseCourse(row, 0.07, px / 0.75), houseCourse(across, 0.025, px / 2.2));
    tone = 1.0 + 0.22 * (shopHash(floor(across) + 7.0 * floor(row)) - 0.5) * clamp(1.4 - px, 0.0, 1.0);
    // (Dark bricks are laid in dark mortar.)
    let mortar = vec3f(0.50, 0.48, 0.44) * min(1.0, 0.1 + 6.0 * dot(paint, vec3f(0.33)));
    return mix(paint * tone, mortar, joint * 0.55) * light * houseLean(uv, size, mat);
  } else if (size.y > 10.0 && size.x > 5.0 && stuff == 9u && kind >> 8u >= 16u && ((kind >> 8u) - 16u) % 10u >= 2u) {
    // The town's painted timber: lapped boards, as the wall behind has.
    let row = at.y / 1.4;
    let seen = clamp(1.3 - px, 0.0, 1.0);
    tone = 1.0 + (0.05 * (fract(row) - 0.5) + 0.04 * (shopHash(floor(row)) - 0.5)) * seen - 0.26 * houseCourse(row, 0.06, px / 1.4);
  } else if (size.y < 3.5 && size.x > size.y && mat != ${HOUSE_END}.0) {
    // A moulding: its upper edge catches the sky and its lower one turns under.
    tone = 0.90 + 0.20 * smoothstep(0.55, 1.0, uv.y) - 0.30 * smoothstep(0.30, 0.0, uv.y);
  }
  if (mat == ${HOUSE_END}.0) { tone *= 0.90; }
  return paint * light * tone * houseLean(uv, size, mat);
}
// A little less light down the length of a post and along the foot of a panel, so that large plain pieces are not flat.
fn houseLean(uv: vec2f, size: vec2f, mat: f32) -> f32 {
  let edge = min(uv.x, 1.0 - uv.x) * size.x;
  let bevel = select(1.0, 0.86 + 0.14 * smoothstep(0.0, 0.45, edge), size.x > 2.5 && mat != ${HOUSE_END}.0);
  return bevel * (0.95 + 0.05 * uv.y);
}
// How far inside its opening a place of a window is, cells: less than nothing is in the wall round it.
fn houseHole(at: vec2f, size: vec2f, curve: u32) -> f32 {
  let half = 0.5 * size.x;
  let x = at.x - half;
  var top = size.y - at.y;
  if (curve > 0u) {
    let rise = select(max((half - 0.6) * 0.35, 2.0), half - 0.6, curve == 2u);
    let head = houseArch(x, half - 0.6, select(-rise, rise, curve == 2u)) - (at.y - (size.y - rise));
    top = min(top, head * select(0.85, 0.62, abs(x) > 0.6 * half));
  }
  return min(half - 0.45 - abs(x), min(top, at.y + 0.35));
}
fn houseWindow(i: Out, over: vec2f, size: vec2f, paint: vec3f, sun: vec3f, sky: vec3f, light: vec3f, px: f32) -> vec3f {
  let word = u32(i.uvRect.w);
  let look = u32(i.fade.y);
  let cased = (look & 1u) == 1u;
  let curve = (look >> 1u) & 3u;
  let columns = f32((word >> 8u) & 15u);
  let rows = f32((word >> 12u) & 15u);
  let half = 0.5 * size.x;
  let ndc = i.curClip.xy / i.curClip.w;
  let ray = normalize(u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y));
  // The window is set back in the wall: the panel is the mouth of its opening, and the eye looks past the reveal.
  let slant = vec2f(dot(ray, vec3f(i.norm.z, 0.0, -i.norm.x)), ray.y) / max(-dot(ray, i.norm), 0.06);
  let mouth = houseHole(over, size, curve);
  if (mouth < -0.8) { discard; }
  let around = vec3f(f32((look >> 3u) & 127u), f32((look >> 10u) & 127u), f32((look >> 17u) & 127u)) / 127.0;
  let at = over + slant * select(0.9, 1.75, cased);
  let inner = houseHole(at, size, curve);
  if (inner < 0.0 || mouth < 0.0) {
    let t = clamp(mouth / max(mouth - inner, 0.01), 0.0, 1.0);
    // Its head is dark, its sill sees the sky, and its sides are between.
    let past = vec2f(abs(at.x - half) - half + 0.45, select(-0.35 - at.y, at.y - size.y, slant.y > 0.0));
    let ends = select(0.98, select(0.50, 0.60, curve > 0u), slant.y > 0.0);
    let face = select(ends, 0.74, past.x > past.y && past.x > 0.0);
    return around * around * light * face * (1.0 - 0.28 * t);
  }
  let x = at.x - half;
  let stile = select(1.15, 1.30, cased);
  let edge = inner + 0.15;
  let frame = 1.0 - clamp((edge - stile) / max(px, 0.05) + 0.5, 0.0, 1.0);
  // Panes: the upright bars, and across them the meeting rail or the rows of a steel sash.
  let clear = vec2f(size.x - 2.0 * stile, size.y - stile - 0.8);
  let q = (at - vec2f(stile, 0.8)) / clear;
  let bar = vec2f(abs(q.x * columns - round(q.x * columns)) / columns * clear.x, abs(q.y * rows - round(q.y * rows)) / rows * clear.y);
  let slim = select(0.34, 0.26, columns * rows > 6.0);
  let rail = houseLine(bar.y, slim + 0.08, px);
  let bars = max(houseLine(bar.x, slim, px) * step(1.5, columns), rail * step(1.5, rows));
  let wood = max(frame, bars);
  let round = 0.80 + 0.26 * smoothstep(0.0, 0.6, abs(edge - 0.6 * stile)) * step(0.0, x);
  let sash = paint * light * select(round, 0.92, bars > frame);
  if (wood >= 0.999) { return sash; }
  var pane = i;
  pane.uvRect = vec4f(size.x, i.uvRect.y, size.y, f32(word & 255u));
  let bare = min(min(edge - stile, bar.x - slim), bar.y - slim);
  let room = sashRoom(pane, ray, at, size, max(bare, 0.0), sun, sky);
  return mix(room, sash, wood);
}
`
