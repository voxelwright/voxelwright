// What the world's cells are made of: the materials table and the paint, autotile, landmark, neon, leaf and wall WGSL (#1603).
import { NEON_LIGHTS } from './config.ts'
import { SPAN_LINE } from './span.ts'
import { SPAN_LIGHT } from './span-light.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'

/**
 * The landmarks' own lights by night (#450, heroes.rs `night`): the crown of lamps on Salesforce Tower, the Pyramid's
 * lit spire and its beacon. Whatever is drawn inside a landmark's lit part, cells or the far model's faces, gives
 * off its light: one rule for both, so a landmark is lit one way from across the city and from under it, and no
 * tile is baked again for it. Needs `g`. `p` is a point measured as the eye is (cells), `wide` how many metres a
 * pixel covers there. The answer is light to add, before the weather's share of the dark is taken. With it a lit bridge's
 * (span-light.ts).
 */
export const LANDMARK_LIGHT = /* wgsl */ `
// Radius of the illuminated envelope at a fraction of its height. The corners
// of its square plan and projecting skin also receive light.
fn beaconRadius(h: Beacon, t: f32) -> f32 {
  return mix(h.at.w, h.span.z, t) * 1.45 + 3.0;
}
fn landmarkLight(p: vec3f, wide: f32) -> vec3f {
  var out = vec3f(0.0);
  for (var i = 0u; i < 8u; i++) {
    let h = g.beacon[i];
    if (h.colour.a <= 0.0) { break; }
    let q = (p - h.at.xyz) * 0.1;
    if (q.y < h.span.x - 0.5 || q.y > h.span.y + 1.0) { continue; }
    let t = clamp((q.y - h.span.x) / max(h.span.y - h.span.x, 1.0), 0.0, 1.0);
    if (length(q.xz) > beaconRadius(h, t)) { continue; }
    var light = h.colour.a;
    if (h.span.w > 0.0) {
      // A screen of lamps behind a grid: dark rings across it while they are wider than a pixel, and a slow tide of
      // brighter and dimmer going up it, as what the screen shows moves.
      let ring = smoothstep(0.0, 0.5, abs(fract(q.y / h.span.w) - 0.5) * 2.0);
      light *= mix(0.5 + 0.5 * ring, 0.75, smoothstep(0.25, 0.6, wide / h.span.w));
      light *= 0.8 + 0.2 * sin(q.y * 0.21 - g.time * 0.45) + 0.12 * sin(q.y * 0.07 + g.time * 0.17);
    } else {
      // Lit from within, brighter towards its point.
      light *= 0.3 + 0.7 * t;
    }
    out += h.colour.rgb * light;
  }
  return out;
}
// The lamp at a landmark's very top: far brighter than a wall, a point from across the city.
fn landmarkLamp(p: vec3f) -> vec3f {
  for (var i = 0u; i < 8u; i++) {
    let h = g.beacon[i];
    if (h.colour.a <= 0.0) { break; }
    let q = (p - h.at.xyz) * 0.1;
    if (h.more.x > 0.0 && q.y > h.span.y - h.more.x && q.y <= h.span.y + 1.0 && length(q.xz) < h.span.z * 1.45 + 3.0) { return h.colour.rgb * 7.5; }
  }
  return vec3f(0.0);
}
${SPAN_LINE}${SPAN_LIGHT}`

/**
 * Neon blade signs' light wash on nearby walls and roofs by night (#429, boards.ts `neon`).
 * Kept in `Globals.neon` (2 slots) rather than `LocalLights` / `lights-cluster.ts` because `LocalLights` caps reach
 * at 105–400 m (555 California sits ~1.1 km from Ina Coolbrith Park), `far.ts` does not bind `LocalLights`, and a tall
 * neon blade is a vertical line emitter with a per-letter chase rather than a point/spot light.
 * One rule shared by the far model (`far.ts`, lazy additive `vsNeon`/`fsNeon` overlay with `depthCompare: 'equal'` over
 * only overlapping sections) and the march's cells (`march.ts`, lazy additive `march-neon` overlay over `vis0`/`vis1`
 * only when marched cells overlap an emitter's reach), so a sign washes its tower the same way from the park and up
 * close while leaving `shadeFar`, `march-shade`, out-of-range views, and daytime/dark frames at zero shader overhead.
 * Needs `g`. `p` is anchor-relative cells, `n` unit surface normal, `rd` unit view ray (eye to surface), `albedo`
 * linear surface colour, `rough` roughness (0..1). Returns linear HDR radiance to add (caller gates on night and scales
 * by `dark`).
 */
export const NEON_LIGHT = /* wgsl */ `
fn neonBit(mask: u32, idx: i32, n: i32) -> f32 {
  let k = clamp(idx, 0, n - 1);
  return f32((mask >> u32(k)) & 1u);
}
fn neonOne(h: Neon, p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32) -> vec3f {
  // Fast horizontal cylinder reject (4 ALU ops, zero divisions): skips >98% of skyline pixels immediately.
  let dx = h.base.x - p.x;
  let dz = h.base.z - p.z;
  let xz2 = dx * dx + dz * dz;
  if (xz2 * h.cyan.w >= 1.0) { return vec3f(0.0); }
  var out = vec3f(0.0);
  let qy = clamp(p.y, h.base.y, h.base.y + h.base.w);
  let dy = qy - p.y;
  let d2 = xz2 + dy * dy;
  let norm2 = d2 * h.cyan.w;
  if (norm2 < 1.0) {
    let invD = inverseSqrt(max(d2, 16.0));
    let L = vec3f(dx, dy, dz) * invD;
    let ndl = dot(n, L);
    if (ndl > -0.05) {
      let win = 1.0 - norm2 * norm2;
      let att = (win * win) / (1.0 + d2 * h.red.w);
      var redShare = 0.0;
      let count = i32(h.chase.y);
      if (count > 0 && h.chase.x != 0u) {
        let u = (qy - h.base.y) / h.base.w;
        let pos = (1.0 - u) * f32(count) - 0.5;
        let i0 = i32(floor(pos));
        let f = pos - f32(i0);
        let b0 = neonBit(h.chase.x, i0 - 1, count);
        let b1 = neonBit(h.chase.x, i0, count);
        let b2 = neonBit(h.chase.x, i0 + 1, count);
        let b3 = neonBit(h.chase.x, i0 + 2, count);
        let local = mix(b0 * 0.25 + b1 * 0.50 + b2 * 0.25, b1 * 0.25 + b2 * 0.50 + b3 * 0.25, f);
        let whole = f32(countOneBits(h.chase.x)) / f32(count);
        redShare = mix(local, whole, 0.28);
      }
      let rad = (h.cyan.rgb * (1.0 - 0.84 * redShare) + h.red.rgb * redShare) * att;
      let diff = clamp((ndl + 0.05) / 1.05, 0.0, 1.0);
      let surf = max(albedo, vec3f(0.05));
      out = surf * rad * diff;
      if (ndl > 0.0) {
        let hv = normalize(L - rd);
        let ndh = max(dot(n, hv), 0.0);
        let smoothness = max(1.0 - rough, 0.0);
        let k = mix(1.5, 12.0, smoothness);
        let r = ndh / (k - (k - 1.0) * ndh);
        let r2 = r * r;
        let f1 = 1.0 - clamp(dot(-rd, n), 0.0, 1.0);
        let f2 = f1 * f1;
        let fres = 0.05 + 0.45 * f2 * f2;
        let spec = (r2 * r2) * (0.40 * smoothness * smoothness) * (0.35 + fres) * clamp(ndl * 2.5, 0.0, 1.0);
        out += rad * spec;
      }
    }
  }
  if (h.top.w > 0.0) {
    let toT = h.top.xyz - p;
    let td2 = dot(toT, toT);
    let tnorm2 = td2 * h.cyan.w * 2.25;
    if (tnorm2 < 1.0) {
      let tInvD = inverseSqrt(max(td2, 16.0));
      let tL = toT * tInvD;
      let tNdl = dot(n, tL);
      if (tNdl > -0.05) {
        let twin = 1.0 - tnorm2 * tnorm2;
        let tatt = (twin * twin) / (1.0 + td2 * h.red.w * 2.0);
        let tDiff = clamp((tNdl + 0.05) / 1.05, 0.0, 1.0);
        let tRad = vec3f(1.0, 0.58, 0.16) * (h.top.w * tatt);
        out += max(albedo, vec3f(0.05)) * tRad * tDiff;
      }
    }
  }
  return out;
}
fn neonLight(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32) -> vec3f {
  var sum = vec3f(0.0);
  for (var i = 0u; i < ${NEON_LIGHTS}u; i++) {
    let h = g.neon[i];
    if (h.base.w <= 0.0) { break; }
    sum += neonOne(h, p, n, rd, albedo, rough);
  }
  let peak = max(sum.r, max(sum.g, sum.b));
  if (peak <= 0.50) { return sum; }
  return sum / (1.0 + (peak - 0.50) * 1.15);
}
`

/**
 * A tree's crown by night (#450). A crown in a city is lit from under and from the side by the sky's glow and the
 * street's lamps, clump by clump: clumps of 30 cells counted from the world's corner (`g.fog.w`, `-g.sea`,
 * `g.fogTint.a`), so they stay put across 64-cell anchor hops (#407). Shared by march and far.ts (both bind `g`).
 *
 * `standIn` is how much of the lamps' part to add: it stands in for lamps that are too far off to be lights of the
 * frame. Where the frame's own lamps light the crown it is 0, or the crown is lit twice (#2504).
 *
 * `LEAF_LAMP` is what a crown gives back of a lamp's light, against a solid wall of the same paint (#2504). A crown is
 * leaves and gaps: most of a near light goes in between them and is lost. Without it a tree by a lamp was the brightest
 * thing in a night street, a flat yellow-green, brighter than the painted wall behind it.
 */
export const LEAF_LAMP = 0.2
export const LEAF_NIGHT = /* wgsl */ `
fn leafNight(albedo: vec3f, n: vec3f, at: vec3f, standIn: f32) -> vec3f {
  let corner = vec3i(vec3f(g.fog.w, -g.sea, g.fogTint.a));
  let hi = vec3i(floor(vec3f(corner) / 21000.0));
  let lo = vec3f(corner - hi * 21000);
  let c = hi * 700 + vec3i(floor((lo + at) / 30.0));
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  let clump = f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
  let glow = vec3f(0.62, 0.5, 0.46) * (0.35 + 0.3 * max(n.y, 0.0));
  let lamps = vec3f(1.0, 0.72, 0.4) * (0.2 + 0.5 * max(-n.y, 0.0) + 0.3 * (1.0 - abs(n.y))) * (0.25 + 1.1 * clump * clump);
  return albedo * (glow + lamps * standIn) * 0.95;
}
`

/** The paints of tree trunks, palm stems and street poles (core/src/bay/query.rs `tree_cell`, bay/street_furniture.py): wood that is no wall. */
export const BARE_WOOD = [45, 46, 55] as const

/**
 * A wall's windows by night from where its panes are too small to be cells (#450): one rule for the far model's faces
 * (far.ts) and for the march's own coarse cells.
 */
export const NIGHT_WALL = /* wgsl */ `
fn within(at: f32, lo: f32, hi: f32, wide: f32) -> f32 {
  return clamp((at - lo) / wide + 0.5, 0.0, 1.0) * clamp((hi - at) / wide + 0.5, 0.0, 1.0);
}
fn wallHash(p: vec2f, k: u32) -> f32 {
  var h = (u32(i32(p.x)) * 73856093u) ^ (u32(i32(p.y)) * 83492791u) ^ (k * 2654435761u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
const WALL_RUN = 6.0;
fn nightWall(fx: f32, fy: f32, ax: f32, ay: f32, pw: f32, y0: f32, ph: f32, seed: u32, least: f32) -> vec4f {
  let storey = floor(fy);
  let whole = wallHash(vec2f(0.0, 0.0), seed);
  let busy = max(0.16 + 0.34 * whole, least);
  let hf = wallHash(vec2f(7.0, storey), seed);
  let floorShare = min(busy * (0.2 + 2.4 * hf * hf), 0.96);
  let run = floor(fx / WALL_RUN + hf * WALL_RUN);
  let on = step(1.0 - floorShare, wallHash(vec2f(run, storey), seed + 31u));
  let hp = wallHash(vec2f(floor(fx), storey), seed + 77u);
  let own = step(0.14, hp) * (0.55 + 0.45 * fract(hp * 13.0));
  let bx = smoothstep(0.3, 0.8, ax);
  let by = smoothstep(0.3, 0.8, ay);
  let brun = max(smoothstep(0.3, 0.8, ax / WALL_RUN), by);
  let share = mix(mix(on, floorShare, brun), busy, by);
  let along = mix(within(fract(fx), 0.5 - pw * 0.5, 0.5 + pw * 0.5, ax) * own, pw * 0.67, bx);
  let up = mix(within(fract(fy), y0, y0 + ph, ay), ph, by);
  let cold = step(0.92, wallHash(vec2f(3.0, storey), seed + 5u)) * (1.0 - by);
  let tint = mix(mix(vec3f(1.0, 0.64, 0.32), vec3f(1.0, 0.82, 0.56), fract(whole * 7.0)), vec3f(0.78, 0.9, 1.0), cold);
  return vec4f(tint, along * up * share);
}
`

/**
 * Each material's own colour and how its cells differ from one another (wander), then roughness, mirror, glow,
 * and metallic (#165: steel/chrome/vehicles use GGX metallic Fresnel). Sixteen of each (32 bytes per material).
 */
export function materials(): Float32Array<ArrayBuffer> {
  const M: [string, number, number, number, number, number][] = [
    ['#000000', 0, 1, 0, 0, 0],
    ['#6b5440', 0.9, 0.95, 0, 0, 0], // earth
    ['#7d7a76', 0.8, 0.9, 0, 0, 0], // rock
    ['#5f8a3c', 0.7, 0.95, 0, 0, 0], // grass
    ['#d9c79a', 0.6, 0.95, 0, 0, 0], // sand
    ['#2f6f86', 0.15, 0.06, 0.9, 0, 0], // water
    ['#4c4e54', 0.35, 0.92, 0, 0, 0], // asphalt
    ['#a9a69f', 0.5, 0.85, 0, 0, 0], // concrete
    ['#a4553d', 0.9, 0.9, 0, 0, 0], // brick
    ['#cfc6b4', 0.3, 0.9, 0, 0, 0], // plaster
    ['#b98a5a', 0.7, 0.75, 0, 0, 0], // wood
    ['#9fc3d6', 0.1, 0.05, 0.75, 0, 0], // glass
    ['#8f959c', 0.25, 0.38, 0, 0, 0.24], // steel: painted/structural steel keeps diffuse fill; bare/polished chrome boosts in march-shade.ts
    ['#4f8a3a', 1.2, 0.95, 0, 0, 0], // leaves
    ['#4a4744', 0.6, 0.95, 0, 0, 0], // roofing
    ['#ffe2a8', 0.05, 0.45, 0, 1, 0.15], // lamp
  ]
  const out = new Float32Array(16 * 8)
  M.forEach(([hex, wander, rough, mirror, glow, metallic], i) => {
    for (let c = 0; c < 3; c++) out[i * 8 + c] = (parseInt(hex.slice(1 + c * 2, 3 + c * 2), 16) / 255) ** 2.2
    out.set([wander, rough, mirror, glow, metallic], i * 8 + 3)
  })
  return out
}

/** What a face of a cell looks like: bricks, stucco, wood planks, concrete slabs, shingles, grass, and wear. */
export const PAINT = /* wgsl */ `
fn hash3i(c: vec3i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
fn soft(p: vec2f, seed: u32) -> f32 {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash3i(vec3i(i0.x, i0.y, 0), seed), hash3i(vec3i(i1.x, i0.y, 0), seed), u.x), mix(hash3i(vec3i(i0.x, i1.y, 0), seed), hash3i(vec3i(i1.x, i1.y, 0), seed), u.x), u.y);
}
fn paintBase(kind: u32) -> vec3f {
  let stuff = kind & 15u;
  let m = looks.material[stuff];
  let ci = (kind >> 8u) & 255u;
  var base = m.colour;
  if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { base = looks.palette[ci].rgb; }
  return base;
}
fn paint(kind: u32, cell: vec3i, n: vec3f, fine: f32, q: vec3f, sharp: f32) -> vec3f {
  let stuff = kind & 15u;
  let m = looks.material[stuff];
  var base = paintBase(kind);
  var own = 0.5;
  if (fine > 0.0) { own = hash3i(cell, 1u); }
  let blot = hash3i(cell >> vec3u(2u), 2u);
  var v = 1.0 + ((own - 0.5) * 0.4 * fine + (blot - 0.5) * 0.16) * m.wander;
  let wall = abs(n.y) < 0.5;
  var along = cell.x;
  var across = cell.z;
  if (abs(n.x) > 0.5) { along = cell.z; across = cell.x; }
  var up = cell.y;
  if (!wall) { up = cell.z; across = cell.y; }
  if (wall && min(abs(n.x), abs(n.z)) > 0.02) { across = 0; }
  var fa = q.x;
  var fu = q.y;
  if (abs(n.x) > 0.5) { fa = q.z; }
  if (!wall) { fu = q.z; }
  let lines = clamp((sharp - 2.0) / 4.0, 0.0, 1.0) * fine;
  let grain = clamp((sharp - 4.0) / 6.0, 0.0, 1.0) * fine;
  var speck = 0.0;
  if (grain > 0.0) {
    let sub = vec2u(clamp(vec2f(fa, fu) * 4.0, vec2f(0.0), vec2f(3.0)));
    speck = hash3i(cell, 40u + sub.x + 4u * sub.y) - 0.5;
  }
  var over = vec4f(0.0);
  if ((kind & 16u) != 0u) { return base * max(0.88 + (own - 0.5) * 0.34 * fine + (blot - 0.5) * 0.2 + speck * 0.24 * grain, 0.2); }
  let on = vec2f(f32(along), f32(up)) + vec2f(fa, fu) * fine;
  var worn = 0.0;
  if (stuff == 8u || stuff == 9u || stuff == 7u || stuff == 14u || stuff == 6u || stuff == 1u || stuff == 3u) {
    worn = (soft(on / 16.0 + vec2f(f32(across >> 3u) * 7.3, 0.0), 3u) - 0.5) * 1.5;
  }
  if (stuff == 8u) {
    let brick = vec3i((along + (up & 1)) >> 1u, up, across);
    let shade = hash3i(brick, 4u);
    v = 1.0 + ((shade - 0.5) * 0.44 - select(0.0, 0.22, shade > 0.9)) * fine + (own - 0.5) * 0.08 * fine + worn * 0.12 + speck * 0.1 * grain;
    if (wall) {
      let starts = ((along + (up & 1)) & 1) == 0;
      over = vec4f(0.56, 0.54, 0.5, max(step(fu, 0.17), select(0.0, step(fa, 0.11), starts)) * lines * 0.85);
    }
  } else if (stuff == 9u) {
    if (wall) {
      let lower = (up & 1) == 0;
      let course = select(0.0, 1.0, !lower && fu > 0.78);
      let fine_band = clamp((sharp - 2.0) / 2.0, 0.0, 1.0);
      v -= mix(mix(0.025, select(0.0, 0.06, lower), fine_band) * fine, course * 0.16 + ((f32(up & 1) + fu) * 0.5 - 0.5) * 0.035, lines);
    }
    v += worn * 0.11 + speck * 0.055 * grain;
  } else if (stuff == 10u) {
    var plank = vec3i(along >> 1u, across, 0);
    var run = up;
    if (!wall) { plank = vec3i(cell.z >> 1u, cell.y, 1); run = cell.x; }
    v = 1.0 + ((hash3i(plank, 5u) - 0.5) * 0.3 + (hash3i(vec3i(plank.x, plank.y, run >> 2u), 6u) - 0.5) * 0.12) * fine + (own - 0.5) * 0.06 * fine;
    var pa = fa;
    var first = (along & 1) == 0;
    if (!wall) { pa = q.z; first = (cell.z & 1) == 0; }
    if (first && pa < 0.1) { v -= 0.4 * lines; }
    v += (hash3i(vec3i(plank.x * 8 + i32(pa * 4.0) + select(4, 0, first), plank.y, run >> 3u), 12u) - 0.5) * 0.12 * grain;
  } else if (stuff == 7u) {
    if (((along & 15) == 0 || (up & 15) == 0)) {
      let joint = max(select(0.0, step(fa, 0.16), (along & 15) == 0), select(0.0, step(fu, 0.16), (up & 15) == 0));
      v -= mix(0.14 * fine, joint * 0.32, lines);
    }
    v += worn * 0.14 + speck * 0.08 * grain;
  } else if (stuff == 14u) {
    let row = select(cell.z, cell.y, wall);
    let shingle = vec3i((along + (row & 1)) >> 1u, cell.y, cell.z);
    let shade = hash3i(shingle, 7u);
    let course_lip = step(0.82, fu);
    let tab_seam = select(0.0, step(fa, 0.12), ((along + (row & 1)) & 1) == 0);
    v = 1.0 + (shade - 0.5) * 0.34 * fine + worn * 0.12 + speck * 0.1 * grain;
    v -= max(course_lip * 0.24, tab_seam * 0.18) * lines;
  } else if (stuff == 6u || stuff == 1u || stuff == 3u) {
    if (stuff == 6u) {
      v += worn * 0.18 + speck * 0.09 * grain + select(0.0, 0.12, speck > 0.46) * grain;
    } else if (stuff == 1u) {
      v += worn * 0.14 + speck * 0.16 * grain;
    } else {
      let tuft = soft(on / 5.0, 31u) - 0.5;
      base = mix(base, vec3f(0.42, 0.4, 0.12), clamp(worn * 0.55 + tuft * 0.25 + 0.14, 0.0, 0.4));
      v += tuft * 0.22 + speck * 0.24 * grain;
      if (speck > 0.3) { base = mix(base, vec3f(0.5, 0.52, 0.16), grain * 0.5); }
    }
  }
  if (stuff == 13u) { v += speck * 0.24 * grain; }
  if (stuff == 2u || stuff == 4u) { v += speck * 0.1 * grain; }
  return mix(base * max(v, 0.2), over.rgb, over.a);
}
`

/**
 * Architectural auto-tiling (#226): a face of a fine cell takes trim from the cells round it, as building blocks do,
 * at no geometry cost. Only the march's shading has `kindAt`, so this lives beside PAINT and not in it (pieces.ts
 * shares PAINT). A wall's pixel asks of the cell over it, the one under it (unless it stands on the ground), the one
 * at its foot in front, and the one beside it on its nearer side (and, where that is open, the one behind that).
 * On a wall of brick, plaster, concrete or wood:
 *   - coping or sill: open air, glass or another material over it gives a cap of stone, its top lit, a shadow line
 *     along its foot;
 *   - lintel: open air or glass under it gives a course of stone with a drip line along its foot;
 *   - plinth: ground in front of its foot gives a darker course of stone with a lit chamfer and a joint on top;
 *   - arris: an outside corner (open beside and behind that) or a window's glass beside gives a chamfered edge, so a
 *     post one cell wide is fluted on both sides;
 *   - seam: earth, grass or sand at its foot or beside it stains it with moss or dirt, feathered by noise. A paved
 *     top face (asphalt, concrete, brick, plaster) takes the same seam from terrain beside it.
 * Stone replaces a whole cell's pattern (wood keeps its own). Bands inside a cell are smoothed by a pixel's width,
 * hairlines show only where a cell is six pixels or more, and the whole fades out by two and a half pixels a cell,
 * past which no lookup is made.
 */
// (Its neighbour cells are asked through the shading's `kindNear`, march-shade.ts: one walk down the tree a block, #704.)
export const AUTOTILE = /* wgsl */ `
fn tileOpen(k: u32) -> bool { return k == 0u || (k & 15u) == 11u; }
fn tileSolid(k: u32) -> bool { return k != 0u && (k & 15u) != 5u && (k & 15u) != 11u; }
fn tileTerrain(k: u32) -> bool { let s = k & 15u; return k != 0u && (s == 1u || s == 3u || s == 4u); }
fn tileBand(x: f32, lo: f32, hi: f32, w: f32) -> f32 { return smoothstep(lo - w, lo + w, x) * (1.0 - smoothstep(hi - w, hi + w, x)); }
// What terrain leaves on a wall's foot: a stain of its hue (moss from grass, dirt from earth and sand), as a factor on the wall's own colour.
fn tileStain(k: u32) -> vec3f {
  let s = k & 15u;
  let ci = (k >> 8u) & 255u;
  var own = looks.material[s].colour;
  if (ci != 0u) { own = looks.palette[ci].rgb; }
  if (s == 3u) { own = mix(own, looks.material[1u].colour, 0.35); }
  let hue = own / max(dot(own, vec3f(0.3, 0.55, 0.15)), 0.02);
  return mix(vec3f(1.0), hue, 0.45) * 0.84;
}
// A dressing of stone (coping, sill, lintel, plinth): a pale stone of about the wall material's own lightness, its
// blocks a little different from each other, laid over the wall's pattern so no brick joint shows through it.
fn tileStone(kind: u32, block: f32) -> vec3f {
  let ci = (kind >> 8u) & 255u;
  var own = looks.material[kind & 15u].colour;
  if (ci != 0u) { own = looks.palette[ci].rgb; }
  let lum = dot(own, vec3f(0.3, 0.55, 0.15));
  return vec3f(mix(lum, 0.3, 0.55)) * vec3f(0.97, 0.94, 0.88) * (0.93 + 0.14 * hash3i(vec3i(i32(floor(block)), 0, 0), 70u));
}
// What a face's neighbours say of its trim, all but the paint. The walks down the tree ask for it first, while the pixel
// holds little else, and \`autotilePaint\` lays it once the wall's own colour is known (#2855). \`tint\`: the kind whose
// hue stains the wall.
struct TileTrim { stone: f32, block: f32, shade: f32, creep: f32, tint: u32 }
fn autotileAsk(kind: u32, cell: vec3i, level: u32, n: vec3f, q: vec3f, sharp: f32) -> TileTrim {
  let none = TileTrim(0.0, 0.0, 1.0, 0.0, 0u);
  let fade = clamp((sharp - 2.5) / 4.0, 0.0, 1.0);
  if (fade <= 0.0 || (kind & 80u) != 0u) { return none; }
  let stuff = kind & 15u;
  let structural = stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u;
  let paved = stuff == 6u || stuff == 7u || stuff == 8u || stuff == 9u;
  if (!structural && !paved) { return none; }
  let c = cell - g.level[level].cells;
  // Past the edge of the level's box every cell reads as air: a cell next to it would take false trim, so it takes none.
  if (any(c < vec3i(1)) || any(c >= vec3i(g.level[level].boxSize) - vec3i(1))) { return none; }
  let px = 1.0 / max(sharp, 1.0);
  let w = max(px * 0.7, 0.015);
  let crisp = clamp((sharp - 6.0) / 6.0, 0.0, 1.0) * fade;
  let masonry = stuff == 7u || stuff == 8u;
  let up = vec3i(0, 1, 0);
  var v = 1.0;
  var stone = 0.0;
  var block = 0.0;
  var tint = 0u;
  var creep = 0.0;
  if (abs(n.y) < 0.5) {
    let out = vec3i(round(n));
    var t = vec3i(1, 0, 0);
    var fa = q.x;
    if (abs(n.x) > 0.5) { t = vec3i(0, 0, 1); fa = q.z; }
    let fu = q.y;
    let along = f32(dot(cell, t)) + fa;
    block = floor(along / 6.0) + f32(cell.y) * 31.0;
    let low = kindNear(c - up + out, level);
    let grounded = tileSolid(low);
    if (structural) {
      let above = kindNear(c + up, level);
      if (tileOpen(above) || ((above & 15u) != stuff && !tileTerrain(above))) {
        // Coping or sill: a stone cap, its top arris lit, a shadow line under its lip.
        stone = select(0.0, 0.8, masonry);
        v *= 1.06 + 0.07 * smoothstep(0.8 - w, 0.8 + w, fu);
        v *= 1.0 - 0.28 * crisp * (1.0 - smoothstep(0.08 - w, 0.08 + w, fu));
      } else if (!grounded && tileOpen(kindNear(c - up, level))) {
        // Lintel or soffit edge: a stone course with a drip line along its foot.
        stone = select(0.0, 0.7, masonry);
        v *= 1.0 - 0.3 * crisp * (1.0 - smoothstep(0.1 - w, 0.1 + w, fu));
      }
      if (grounded && !(stuff == 7u && (low & 15u) == 6u)) {
        // Plinth: a darker stone course on the ground, a lit chamfer and a joint along its top.
        stone = select(0.0, 0.85, masonry);
        v *= 0.84;
        v *= 1.0 + 0.16 * fade * tileBand(fu, 0.8, 0.92, w);
        v *= 1.0 - 0.25 * crisp * smoothstep(0.94 - w, 0.94 + w, fu);
      }
    }
    var side = t;
    var fs = 1.0 - fa;
    if (fa < 0.5) { side = -t; fs = fa; }
    let beside = kindNear(c + side, level);
    if (structural && tileOpen(beside)) {
      var corner = beside != 0u;
      if (!corner) { corner = !tileSolid(kindNear(c + side - out, level)); }
      if (corner) {
        // Arris: a lit chamfer on an outside corner or a window's jamb, a groove just inside it.
        v *= 1.0 + 0.1 * (1.0 - smoothstep(0.15 - w, 0.15 + w, fs));
        v *= 1.0 - 0.22 * crisp * tileBand(fs, 0.15, 0.23, w);
      }
    }
    let lowTerr = tileTerrain(low);
    let besideTerr = tileTerrain(beside);
    if (lowTerr || besideTerr) {
      let rough = (soft(vec2f(along / 2.5, f32(dot(cell, vec3i(n))) * 0.37), 61u) - 0.5) + (soft(vec2f(along * 1.7, fu * 1.7), 62u) - 0.5) * 0.35;
      let mottle = 0.55 + 0.45 * soft(vec2f(along * 4.0, fu * 4.0), 65u);
      if (lowTerr) {
        let reach = 0.35 + 0.7 * rough;
        creep = (1.0 - smoothstep(reach - max(w, 0.12), reach + max(w, 0.12), fu)) * mottle;
        tint = low;
      }
      if (besideTerr) {
        let reach = 0.25 + 0.6 * rough;
        let edge = (1.0 - smoothstep(reach - max(w, 0.12), reach + max(w, 0.12), fs)) * mottle;
        if (edge > creep) { creep = edge; tint = beside; }
      }
    }
  } else if (n.y > 0.5 && paved) {
    // A paved top beside terrain: the terrain's stain creeps over its edge.
    var sx = vec3i(1, 0, 0);
    var dx = 1.0 - q.x;
    if (q.x < 0.5) { sx = vec3i(-1, 0, 0); dx = q.x; }
    var sz = vec3i(0, 0, 1);
    var dz = 1.0 - q.z;
    if (q.z < 0.5) { sz = vec3i(0, 0, -1); dz = q.z; }
    let kx = kindNear(c + sx, level);
    let kz = kindNear(c + sz, level);
    let kxTerr = tileTerrain(kx);
    let kzTerr = tileTerrain(kz);
    if (kxTerr || kzTerr) {
      let at = vec2f(f32(cell.x), f32(cell.z)) + q.xz;
      let rough = (soft(at / 2.5, 63u) - 0.5) + (soft(at * 1.7, 64u) - 0.5) * 0.35;
      let mottle = 0.55 + 0.45 * soft(at * 4.0, 66u);
      let reach = 0.3 + 0.6 * rough;
      let fw = max(w, 0.12);
      if (kxTerr) { creep = (1.0 - smoothstep(reach - fw, reach + fw, dx)) * mottle; tint = kx; }
      if (kzTerr) {
        let edge = (1.0 - smoothstep(reach - fw, reach + fw, dz)) * mottle;
        if (edge > creep) { creep = edge; tint = kz; }
      }
    }
  }
  return TileTrim(stone * fade, block, mix(1.0, v, fade), creep * 0.85 * fade, tint);
}
fn autotilePaint(albedo: vec3f, kind: u32, trim: TileTrim) -> vec3f {
  var col = albedo;
  if (trim.stone > 0.0) { col = mix(col, tileStone(kind, trim.block), trim.stone); }
  col *= trim.shade;
  if (trim.creep > 0.0) { col *= mix(vec3f(1.0), tileStain(trim.tint), trim.creep); }
  return col;
}
`
