// The shade pass WGSL, split from march-shade.ts (#1603). `shadeCode` joins the chunks back into one module.
import { STYLE_C, warmWindowWgsl } from '../style.ts'
import { UPPER_WINDOW_PARALLAX_WGSL, UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import type { World } from '../world.ts'
import type { ShadeCodeDeps } from '../march-shade.ts'

/** Local light and darkness: clustered and retro local lights, openness, lettering, lit windows, rain spill and night panes. */
export function shadeLightsWgsl(world: World, deps: ShadeCodeDeps, useF16: boolean): string {
  return /* wgsl */ `fn evalClusteredLocalLights(
  p: vec3f,
  n: vec3f,
  rd: vec3f,
  albedo: vec3f,
  rough: f32,
  metallic: f32,
  clearcoat: f32,
  wetSurface: f32,
  allowOcclude: bool,
  viewDist: f32,
  screenUv: vec2f,
  linDepth: f32,
) -> vec3f {
  if (clusterParams.counts.x == 0u || linDepth >= clusterParams.upFar.w) { return vec3f(0.0); }
  let cIdx = clusterIndexFor(screenUv, linDepth);
  if (cIdx >= clusterParams.counts.w) { return vec3f(0.0); }
  let cell = clusterGrid[cIdx];
  if (cell.count == 0u) { return vec3f(0.0); }
  let quality = localLights.info.y;
  let V = -rd;
  let occOn = LOCAL_OCCLUDE && allowOcclude && viewDist < 600.0 && (localLights.info.z & 1u) != 0u;
  let wet = localLights.grid.w * wetSurface;
  let back = reflect(rd, vec3f(0.0, 1.0, 0.0));
  let side = normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0));
  ${useF16 ? 'var diffSum = vec3<f16>(0.0h);\n  var specSum = vec3<f16>(0.0h);' : 'var diffSum = vec3f(0.0);\n  var specSum = vec3f(0.0);'}
  let lim = min(cell.count, clusterParams.counts.y);
  let poolCap = clusterParams.counts.z;
  for (var i = 0u; i < lim; i = i + 1u) {
    let slot = cell.offset + i;
    if (slot >= poolCap) { break; }
    let li = clusterLightIndices[slot];
    if (li >= clusterParams.counts.x) { continue; }
    let l = clusterLights[li];
    let toL = l.posRange.xyz - p;
    let d2 = dot(toL, toL);
    let range = max(l.posRange.w, 1e-4);
    let r2 = range * range;
    if (d2 >= r2 || d2 <= 1e-6) { continue; }
    let invD = inverseSqrt(d2);
    let L = toL * invD;
    let spot = localLightSpot(L, l.dirInner.xyz, l.colorType.w, l.dirInner.w, l.extra.w);
    if (spot <= 0.0) { continue; }
    let att = localLightAttenuation(d2, r2, l.extra.x);
    let ndl = dot(n, L);
    if (ndl <= -0.04) { continue; }
    var rad = l.colorType.rgb * (att * spot);
    if (USE_CLUSTER_GOBO) {
      rad *= sampleClusterGobo(l, clusterGobos[li], p);
    }
    if (occOn && l.extra.y > 0.5 && (abs(n.y) < 0.5 || d2 > 10000.0) && d2 > 900.0 && (rad.r + rad.g + rad.b) * max(max(ndl, 0.0), 0.12) > 0.10) {
      let vis = worldClear(p, n, l.posRange.xyz);
      if (vis <= 0.01) { continue; }
      rad *= vis;
    }
    if (!FAST_SHADE && quality >= 1u) {
      let brdf = evalLocalGgxBrdf(n, V, L, albedo, rough, metallic, clearcoat);
      ${useF16 ? 'diffSum = vec3<f16>(min(vec3f(diffSum) + max(albedo * rad * brdf.diffFactor, vec3f(0.0)), vec3f(60000.0)));' : 'diffSum += albedo * rad * brdf.diffFactor;'}
      if (ndl > 0.0) {
        let specBoost = localLightSpecBoost(l.extra.w);
        var sAdd = rad * (brdf.specFactor * specBoost);
        if (wet > 0.02) {
          sAdd += rad * (wetLightSheen(back, side, L, brdf.ndh, wet) * wetLightSpecScale(l.extra.w));
        }
        ${useF16 ? 'specSum = vec3<f16>(min(vec3f(specSum) + max(sAdd, vec3f(0.0)), vec3f(60000.0)));' : 'specSum += sAdd;'}
      }
    } else {
      let diff = select(pow(max(ndl, 0.0), 0.72), max(ndl, 0.0), FAST_SHADE);
      ${useF16 ? 'diffSum = vec3<f16>(min(vec3f(diffSum) + max(albedo * rad * diff, vec3f(0.0)), vec3f(60000.0)));' : 'diffSum += albedo * rad * diff;'}
    }
  }
  return compressLocalLightHdr(vec3f(diffSum), vec3f(specSum));
}

// Light the clustered local lights send back along -rd off a retroreflective surface (lane paint, sign sheeting):
// retro is the surface's share of a sign's sheeting (RETRO_PAINT for paint). Only retroreflective pixels run it, in both
// the ReSTIR and the clustered paths, so it is the same with ReSTIR on or off. No occlusion: what a headlight
// reaches straight back along the look is in view. Softly limited apart from the diffuse sum so a sign can outshine it.
fn retroLocalLights(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, retro: f32, screenUv: vec2f, linDepth: f32) -> vec3f {
  if (clusterParams.counts.x == 0u || linDepth >= clusterParams.upFar.w) { return vec3f(0.0); }
  let cIdx = clusterIndexFor(screenUv, linDepth);
  if (cIdx >= clusterParams.counts.w) { return vec3f(0.0); }
  let cell = clusterGrid[cIdx];
  var sum = vec3f(0.0);
  let lim = min(cell.count, clusterParams.counts.y);
  for (var i = 0u; i < lim; i = i + 1u) {
    let slot = cell.offset + i;
    if (slot >= clusterParams.counts.z) { break; }
    let li = clusterLightIndices[slot];
    if (li >= clusterParams.counts.x) { continue; }
    let l = clusterLights[li];
    let toL = l.posRange.xyz - p;
    let d2 = dot(toL, toL);
    let range = max(l.posRange.w, 1e-4);
    if (d2 >= range * range || d2 <= 1e-6) { continue; }
    let L = toL * inverseSqrt(d2);
    let back = retroReturn(L, rd, n);
    if (back < 0.004) { continue; }
    var spot = 1.0;
    if (l.colorType.w > -1.5) {
      let u = clamp((dot(-L, l.dirInner.xyz) - l.colorType.w) / max(l.dirInner.w - l.colorType.w, 0.001), 0.0, 1.0);
      spot = u * u * (3.0 - 2.0 * u);
    }
    let norm2 = d2 / (range * range);
    let win = 1.0 - norm2 * norm2;
    let srcR = max(l.extra.x, 1.0);
    sum += l.colorType.rgb * (win * win / (srcR * srcR + d2) * spot * back);
  }
  let ret = albedo * sum * (RETRO_GAIN * retro);
  let peak = max(ret.r, max(ret.g, ret.b));
  return ret / (1.0 + max(peak - 2.0, 0.0) * 0.6);
}

fn openness(p: vec3f, n: vec3f, hit: Hit, ground: bool) -> f32 {
  let lv = g.level[hit.level];
  let front = hit.cell - lv.cells + vec3i(n);
  var u = vec3i(1, 0, 0);
  var v = vec3i(0, 0, 1);
  if (abs(n.x) > 0.5) { u = vec3i(0, 1, 0); } else if (abs(n.z) > 0.5) { v = vec3i(0, 1, 0); }
  let q = (p - lv.boxMin) * lv.scale - vec3f(hit.cell - lv.cells);
  let fu = clamp(dot(q, vec3f(u)), 0.0, 1.0);
  let fv = clamp(dot(q, vec3f(v)), 0.0, 1.0);
  let entry = sectorOf(front, hit.level);
  let whole = entry == 0u || (entry & UNIFORM) != 0u;
  var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var mid = 0u;
  if (!whole) { rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = pool[entry + 2u]; mid = midOf(entry, rootLo, rootHi, rootChild, front); }
  var side = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
  for (var i = 0; i < 4; i++) {
    let c = front + select(u, v, i >= 2) * select(-1, 1, (i & 1) == 1);
    if (all((c >> vec3u(6u)) == (front >> vec3u(6u)))) {
      if (entry != 0u) {
        if (!whole && all((c >> vec3u(4u)) == (front >> vec3u(4u)))) { side[i] = f32(solidInMid(entry, mid, c)); } else { side[i] = f32(solidIn(entry, rootLo, rootHi, rootChild, c)); }
      }
      if (ground && side[i] > 0.5) {
        let over = kindAt(c + vec3i(0, 1, 0), hit.level);
        if (over == 0u || (over & 79u) == 71u) { side[i] = 0.0; }
      }
    } else {
      let other = sectorOf(c, hit.level);
      if (other != 0u) {
        if ((other & UNIFORM) != 0u) { side[i] = f32((other & 0xffffu) != 0u); } else { side[i] = f32(solidIn(other, pool[other], pool[other + 1u], pool[other + 2u], c)); }
      }
    }
  }
  let w = side[0]; let e = side[1]; let s = side[2]; let nn = side[3];
  let c00 = 3.0 - (w + s + w * s);
  let c10 = 3.0 - (e + s + e * s);
  let c01 = 3.0 - (w + nn + w * nn);
  let c11 = 3.0 - (e + nn + e * nn);
  return mix(mix(c00, c10, fu), mix(c01, c11, fu), fv) / 3.0;
}

struct Lettered { light: vec3f, own: bool, board: bool }
fn lettered(p: vec3f, n: vec3f, lamp: bool) -> Lettered {
  var out = Lettered(vec3f(0.0), false, false);
  let count = u32(looks.letters[0].w);
  if (count == 0u || any(p < looks.letters[0].xyz) || any(p > looks.letters[1].xyz)) { return out; }
  for (var i = 0u; i < min(count, ${deps.LIT_LETTERS}u); i++) {
    let a = looks.letters[2u + 2u * i];
    let b = looks.letters[3u + 2u * i];
    let facing = min(u32(floor(b.w)), 3u);
    let hue = (fract(b.w) - 0.5) * 2.0;
    let out_ = select(vec3f(1, 0, 0), vec3f(0, 0, 1), (facing & 1u) != 0u) * select(-1.0, 1.0, facing >= 2u);
    let colour = vec3f(1.0, 0.74 + 0.06 * hue, 0.46 + 0.12 * hue);
    let inside = all(p >= a.xyz - vec3f(0.5)) && all(p <= b.xyz + vec3f(0.5));
    if (inside) {
      out.board = true;
      if (lamp) {
        out.own = true;
        out.light = min(mix(colour, vec3f(1.0, 0.95, 0.84), 0.4) * 1.15 * select(0.35, 1.0, dot(n, out_) > 0.5) * a.w, vec3f(1.19));
        return out;
      }
    }
    if (a.w <= 0.0) { continue; }
    let size = max(b.y - a.y, 1.0);
    let to = (a.xyz + b.xyz) * 0.5 + out_ * size * 0.25 - p;
    let falls = 1.0 / (1.0 + dot(to, to) / (size * size * 0.3));
    out.light += colour * a.w * falls * max(dot(n, normalize(to)), 0.0);
  }
  out.light *= 0.6;
  return out;
}

const PANE_LIGHT = ${deps.PANE_LIGHT};
struct WindowGlow { power: f32, tint: vec3f }
fn litWindow(fine: vec3i) -> f32 {
  let w = hash3i(vec3i(fine.x >> 4u, fine.y / 30, fine.z >> 4u), 23u);
  return smoothstep(0.7, 0.72, w) * (0.35 + 0.65 * fract(w * 17.0));
}${STYLE_C ? `
// Style C rain night (#1117 round 5, style.ts NIGHT_RAIN_SPILL): how much a lit room behind this brick throws onto it, by
// litWindow's rooms (1.6 m by one 3 m storey), strongest at the windows' height and none by the floor slabs.
fn rainSpill(fine: vec3i) -> f32 { let fy = f32(((fine.y % 30) + 30) % 30); return litWindow(fine) * smoothstep(3.0, 9.0, fy) * (1.0 - smoothstep(22.0, 29.0, fy)); }` : ''}
${UPPER_WINDOW_PARALLAX_WGSL}
// Coherent per-window night lighting (#352, #1562): bay.rs encodes procedural window states in GLASS colour
// indices 242..247 (sealed upper-story parallax) and 248..255 (ground-floor / storefront / breached).
${STYLE_C ? warmWindowWgsl('windowGlow', 'WindowGlow') : 'fn windowGlow'}(ci: u32, fine: vec3i) -> WindowGlow {
  let wci = select(ci, ci + 6u, ci >= ${UPPER_WINDOW_CI_MIN}u && ci < 248u);
  if (wci >= 248u) {
    if (wci == 248u) { return WindowGlow(0.0, vec3f(0.0)); }
    if (wci == 249u) { return WindowGlow(0.45, vec3f(1.0, 0.64, 0.30)); }
    if (wci == 250u) { return WindowGlow(0.68, vec3f(1.0, 0.68, 0.36)); }
    if (wci == 251u) { return WindowGlow(0.90, vec3f(1.0, 0.74, 0.42)); }
    if (wci == 252u) { return WindowGlow(0.78, vec3f(1.0, 0.82, 0.56)); }
    if (wci == 253u) { return WindowGlow(0.72, vec3f(0.64, 0.80, 1.0)); }
    if (wci == 254u) { return WindowGlow(0.84, vec3f(1.0, 0.76, 0.46)); }
    return WindowGlow(1.00, vec3f(1.0, 0.84, 0.58));
  }
  let w = max(litWindow(fine), select(0.0, 0.8, ci == 146u));
  let warm = mix(vec3f(1.0, 0.66, 0.34), vec3f(0.62, 0.78, 1.0), step(0.93, fract(w * 91.0)));
  return WindowGlow(w, warm);
}
fn inBlock(fine: vec3i) -> vec2f {
  return vec2f(f32(fine.x - i32(floor(f32(fine.x) / 1280.0)) * 1280), f32(fine.z - i32(floor(f32(fine.z) / 800.0)) * 800));
}
fn leavingShadow(ro: vec3f, rd: vec3f, hit: Hit) -> f32 {
  let lv = g.level[hit.level];
  let fine = (hit.kind & 64u) != 0u;
  if (fine && hit.out > hit.t) { return hit.out + 0.0003 / lv.scale; }
  let size = select(1.0, 0.125, fine);
  let q0 = (ro - lv.boxMin) * lv.scale / size;
  let c = floor(q0 + rd * (hit.t * lv.scale / size) + rd * 0.001);
  let out = ((c + max(sign(rd), vec3f(0.0))) - q0) * ((size / rd) / lv.scale);
  return max(min(out.x, min(out.y, out.z)), hit.t) + 0.002 * size / lv.scale;
}

struct PrimaryLit { col: vec3f, n: vec3f, rough: f32, alpha: f32, albedo: vec3f, metallic: f32, trailMirror: f32 }

fn nightPanePattern(p: vec3f, n: vec3f, fine: vec3i, dist: f32, ci: u32) -> f32 {
  let sideways = abs(n.x) > abs(n.z);
  let u = select(p.x, p.z, sideways) * 0.1;
  let v = p.y * 0.1;
  // Procedural building windows (ci >= 248) already have real 10 cm voxel mullions from bay.rs:
  // add room-coherent ceiling falloff, partial blinds, and soft interior depth without misaligned world mullions (#352).
  // Use exact integer cell height (fine.y, 30 cells = 3 m floor) so blinds and gradients stay world-locked across anchor steps.
  ${STYLE_C && world.options.surveyedWalls ? '// The shops have their own fittings instead of residential blinds.\n  if (ci >= 254u) { return 1.0; }' : ''}
  // Min keeps each room's light and tint, using the distant pane average without blind slats.
  if (FAST_SHADE) { return 0.78; }
  if (ci >= ${UPPER_WINDOW_CI_MIN}u) {
    let roomH = hash3i(vec3i(fine.x >> 4u, fine.y / 30, fine.z >> 4u), 53u);
    let floorCell = f32(((fine.y % 30) + 30) % 30);
    let floorV = floorCell * (1.0 / 30.0);
    let ceilGrad = 0.56 + 0.44 * smoothstep(0.10, 0.88, floorV);
    let slatFade = smoothstep(800.0, 200.0, dist);
    let hasBlinds = step(0.55, roomH);
    let blindDrop = 0.52 + 0.28 * fract(roomH * 13.7);
    let slats = 0.44 + 0.10 * sin(floorCell * 2.6) * slatFade;
    let blinds = mix(1.0, slats, hasBlinds * smoothstep(blindDrop - 0.04, blindDrop + 0.04, floorV));
    let interior = 0.78 + 0.22 * soft(vec2f(u * 0.72 + select(shadeExtra.patPaneS.x, shadeExtra.patPaneS.z, sideways), v * 0.72 + shadeExtra.patPaneS.y), 31u);
    return clamp(ceilGrad * blinds * interior * 1.18, 0.25, 1.15);
  }
  let pxM = max(dist, 1.0) * g.pixel * 0.1;
  let bayPx = 0.75 / max(pxM, 1e-4);
  let detail = smoothstep(4.0, 12.0, bayPx);
  let bx = fract(u / 0.75 + select(shadeExtra.patPane.x, shadeExtra.patPane.z, sideways));
  let by = fract(v / 1.40 + shadeExtra.patPane.y);
  let ex = clamp(1.2 * pxM / 0.75, 0.015, 0.12);
  let ey = clamp(1.2 * pxM / 1.40, 0.010, 0.08);
  let frameX = smoothstep(0.08 - ex, 0.08 + ex, bx) * (1.0 - smoothstep(0.92 - ex, 0.92 + ex, bx));
  let frameY = smoothstep(0.07 - ey, 0.07 + ey, by) * (1.0 - smoothstep(0.93 - ey, 0.93 + ey, by));
  let transom = smoothstep(0.025, 0.055 + ey, abs(by - 0.56));
  let mullions = mix(0.10, 1.0, frameX * frameY * transom);
  let grad = 0.42 + 0.58 * smoothstep(0.06, 0.94, by);
  let shade = mix(1.0, mix(0.52, 1.0, step(0.58, hash3i(fine >> vec3u(4u), 19u))), step(0.54, by));
  return mix(0.78, mullions * grad * shade, detail);
}

// Single-site primary surface shading: evaluates paint, slope/diagonal normals, compute GTAO or legacy openness,
// shadows, GGX Metallic/Roughness PBR, night windows/landmarks, and local lights (with LOCAL_OCCLUDE / 3D clustering).
`
}
