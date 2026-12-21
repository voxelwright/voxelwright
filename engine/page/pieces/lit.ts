// The pieces pass WGSL, split from pieces.ts (#1603). `pieceCode` joins the chunks back into one module.
import { PAINT } from '../march.ts'

/** How a piece is lit and painted: car paint and clear coat, the street it reflects, lamps, detail atlases and false-colour views. */
export function pieceLitWgsl(): string {
  return /* wgsl */ `fn smoothSeen(in: Out, rd: vec3f) -> bool {
  if (in.hasSmooth == 0u) { return false; }
  if (u.cell < 1.0 && !eyeInsidePiece() && in.inner == 0u) { return dot(in.lit, -rd) > -0.35; }
  return dot(in.lit, -rd) > 0.0;
}
// The normal a smooth face is lit by: on smooth exterior faces, gently bend grazing normals slightly toward the eye
// instead of snapping back to raw square in.facing (eliminating bright-sky sawtooth fangs along curved horizontal
// bumper, tailgate, and lamp creases, #262).
fn litBy(in: Out, rd: vec3f) -> vec3f {
  let nRaw = normalize(in.lit);
  let flipCab = eyeInsidePiece() && (in.inner != 0u || (in.kind & 15u) == 14u) && dot(nRaw, -rd) < 0.0;
  let n = select(nRaw, -nRaw, flipCab);
  if (u.cell < 1.0 && in.inner == 0u && !eyeInsidePiece()) {
    let nd = dot(n, -rd);
    return select(n, normalize(n - rd * (0.08 - nd)), nd < 0.08);
  }
  let w = select(smoothstep(0.0, 0.06, dot(n, -rd)), max(0.75, smoothstep(-0.22, 0.06, dot(n, -rd))), u.cell < 1.0 && ((in.inner != 0u) || ((in.kind & 15u) == 14u) || ((in.kind & 128u) != 0u)) && eyeInsidePiece());
  return normalize(mix(in.facing, n, w));
}
${PAINT}
// A vehicle's paint (#450: the library's paint role, marked polished by street.ts; kinds.rs POLISHED): a clear coat
// over the colour. It mirrors the sky as the hour colours it, a little face on and more at a glance (Schlick, from
// 0.04), the street where it looks down, and the sun in it is a sheen. Only this body's own faces are asked: nothing
// of the world, so it costs a few multiplies a pixel. Hubs, poles and brass are not paint, and stay as they were.
// In cells finer than the world's a curved panel is a stair of small faces, half of them seen nearly along: the
// glance counts for no more than at 57 degrees, as a pane's does, or a door would be bands of sky.
fn carPaint(col: vec3f, n: vec3f, rd: vec3f, direct: f32) -> vec3f {
  let glance = min(1.0 - clamp(dot(-rd, n), 0.0, 1.0), select(1.0, 0.45, u.cell < 1.0));
  var f = 0.04 + 0.96 * pow(glance, 5.0);
  var envGain = 1.0;
  var coatGain = 1.0;
  if (wbKnobs.fx1.y > 0.5) {
    f = clamp(f * wbKnobs.paint1.y, 0.0, 1.0);
    envGain = wbKnobs.lamps0.w;
    coatGain = wbKnobs.paint0.z;
  }
  let back = reflect(rd, n);
  let sky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(clamp(back.y, 0.0, 1.0), g.skyZenith.a));
  let seen = select(sky, sky * 0.2, back.y < 0.0) * envGain;
  let sunScale = g.lightSun.rgb * mix(0.25, 1.25, g.day);
  let sheen = sunScale * (pow(max(dot(back, u.sun), 0.0), 60.0) * direct * 1.2);
  return col * (1.0 - f * clamp(coatGain, 0.0, 1.0)) + (seen * f + sheen) * coatGain;
}
// What a smooth panel of glass or clear coat mirrors (#38): the sky as the hour colours it, a bright band along the
// horizon (the line down a car's flank), and below it the street: warm with light thrown up from the road near the
// horizon, dark asphalt beneath. Only this body's own faces are asked, as above.
fn streetEnv(back: vec3f, open: f32, edge: f32) -> vec3f {
  let up = clamp(back.y, 0.0, 1.0);
  // Crisp high-contrast automotive sky-to-asphalt reflection environment with gentle sky-cloud luminance variation
  // so upward-facing sunlit hoods & roofs read unmistakably as glossy lacquered metal rather than flat matte clay.
  let cloudVar = 0.90 + 0.22 * sin(back.x * 3.4 + back.z * 2.3) * cos(back.z * 2.7 - back.x * 1.9) * smoothstep(0.06, 0.55, up);
  var sky = mix(g.skyHorizon.rgb * 1.22, g.skyZenith.rgb * 1.15, pow(up, g.skyZenith.a)) * mix(1.0, cloudVar, g.day);
  sky = mix(sky, vec3f(dot(sky, vec3f(0.2126, 0.7152, 0.0722))), 0.22);
  sky += g.skyHorizon.rgb * 0.48 * smoothstep(0.0, max(0.022, edge), back.y) * (1.0 - smoothstep(0.04, 0.22, back.y));
  let near = g.skyHorizon.rgb * vec3f(0.26, 0.23, 0.20);
  let road = g.skyHorizon.rgb * vec3f(0.028, 0.027, 0.029);
  let ground = mix(road, near, smoothstep(-0.16, 0.0, back.y)) * mix(0.62, 1.0, open);
  return mix(ground, sky, smoothstep(-edge, edge, back.y)) * (1.0 - min(tubeLights.header.w, 1.0) * 0.94);
}
// Crisp horizon transition so curved fenders and doors catch an unmistakable liquid clearcoat horizon reflection line.
fn street(back: vec3f, open: f32) -> vec3f { return streetEnv(back, open, 0.026); }
// A smooth car's paint: the clear coat mirrors as Schlick says, the colour under it has a metal's sheen, and the sun is
// a hard small spot in the coat. At a glance the coat mirrors no more than about a third (#255): the chase camera sees the
// roof nearly along it, where Schlick's whole mirror of a blue sky turned a red roof lilac; and what it mirrors there is
// the sky's light more than its blue, so the paint under it keeps its own colour, as a red car's roof does in a photograph (#731).
fn clearCoat(col: vec3f, albedo: vec3f, n: vec3f, rd: vec3f, direct: f32, open: f32, nSpread: f32) -> vec3f {
  let ndv = clamp(dot(-rd, n), 0.0, 1.0);
  var f = 0.04 + 0.35 * pow(1.0 - ndv, 5.0);
  var envGain = 1.0;
  var coatGain = 1.0;
  var coatExp = 190.0;
  if (wbKnobs.fx1.y > 0.5) {
    f = clamp(f * wbKnobs.paint1.y, 0.0, 1.0);
    envGain = wbKnobs.lamps0.w;
    coatGain = wbKnobs.paint0.z;
    if (wbKnobs.paint0.w >= 0.0) {
      coatExp = mix(360.0, 22.0, clamp(wbKnobs.paint0.w, 0.0, 1.0));
    }
  }
  let back = reflect(rd, n);
  let env = street(back, open) * envGain;
  let luma = vec3f(dot(env, vec3f(0.2126, 0.7152, 0.0722)));
  let mirrored = mix(env, luma, 0.8);
  let toSun = max(dot(back, u.sun), 0.0);
  let sunScale = g.lightSun.rgb * mix(0.25, 1.50, g.day);
  // Specular anti-aliasing on high-curvature edges (A-pillars, mirror rims, fender creases) so sharp clearcoat
  // sun glints stay glossy on broad panels without aliasing into harsh white stair-step sparkles.
  let specAA = 1.0 / (1.0 + nSpread * nSpread * 14.0);
  let sheen = sunScale * (pow(toSun, 26.0) * direct * 0.56 * mix(vec3f(1.0), albedo, 0.42) * (0.40 + 0.60 * specAA));
  let coat = sunScale * (pow(toSun, coatExp) * direct * 3.4 * specAA);
  return col * (1.0 - f * clamp(coatGain, 0.0, 1.0)) + (mirrored * f * mix(0.7, 1.0, open) + sheen + coat) * coatGain;
}
// The colour of a smooth car's paint: as made, with a flake in it a fine cell across, not the town's blotches of wear.
fn factoryPaint(kind: u32, fine: vec3f) -> vec3f {
  let ci = (kind >> 8u) & 255u;
  var base = looks.material[kind & 15u].colour;
  if (ci != 0u) { base = looks.palette[ci].rgb; }
  return base * (1.0 + (hash3i(vec3i(floor(fine)), 17u) - 0.5) * 0.04);
}
// What is behind a pane of the world's glass that the march looked through is seen through it, tinted in linear space.
fn behindPane(in: Out) -> vec3f {
  let pane = textureLoad(panes, vec2i(in.pos.xy), 0);
  return select(vec3f(1.0), pane.rgb, pane.a > 0.0 && length(in.seen) > pane.a);
}
struct LampFrame { along: f32, across: f32, faceFwd: f32, rightSide: bool }
fn vehicleLampFrame(in: Out) -> LampFrame {
  let ax = i32(round(u.lampAxis));
  var fwd = vec3f(1.0, 0.0, 0.0);
  if (ax == 2) { fwd = vec3f(-1.0, 0.0, 0.0); }
  else if (ax == 3) { fwd = vec3f(0.0, 0.0, 1.0); }
  else if (ax == 4) { fwd = vec3f(0.0, 0.0, -1.0); }
  let lat = vec3f(-fwd.z, 0.0, fwd.x);
  let mid = select(vec3f(u.midX, u.midY, u.midZ), u.detailSpan.xyz * 0.5, u.detailSpan.x > 0.5);
  let rel = (in.at + u.texOffChar.xyz - in.n * 0.5) - mid;
  let halfLen = max(abs(dot(mid, fwd)), 1.0);
  let halfWide = max(abs(dot(mid, lat)), 1.0);
  let latCoord = dot(rel, lat);
  return LampFrame(dot(rel, fwd) / halfLen, abs(latCoord) / halfWide, dot(in.n, fwd), latCoord >= 0.0);
}
fn cornerMaskOf(lf: LampFrame) -> f32 {
  if (lf.along > 0.35 && lf.faceFwd > -0.5) {
    return select(u.lampMask.x, u.lampMask.y, lf.rightSide);
  }
  if (lf.along < -0.35 && lf.faceFwd < 0.5) {
    let corner = select(u.lampMask.z, u.lampMask.w, lf.rightSide);
    return select(corner, max(u.lampMask.z, u.lampMask.w), lf.across <= 0.16);
  }
  return select(select(u.lampMask.z, u.lampMask.w, lf.rightSide), select(u.lampMask.x, u.lampMask.y, lf.rightSide), lf.along >= 0.0);
}
// Dynamic vehicle lamp emissive (#26): front headlights (warm white, low/high beam), rear tail/brake lamps (crimson,
// blazing >1.0 HDR into glow.ts when braking/handbraking), and crisp white reverse lamps when gear == -1.
fn vehicleLamp(in: Out, albedo: vec3f, lf: LampFrame, cornerMask: f32) -> vec3f {
  let along = lf.along;
  let across = lf.across;
  let faceFwd = lf.faceFwd;
  let head = max(u.lampHead, 0.0) * cornerMask;
  let brake = max(u.lampBrake, 0.0) * cornerMask;
  let rev = max(u.lampRev, 0.0) * cornerMask;
  // Negative u.lampRev drives 4-way amber hazard blinkers (works in broad daylight even when headlights are off).
  let hazard = max(-u.lampRev, 0.0) * cornerMask;
  // Autonomous sensor status cyan/mint LEDs stay crisply lit regardless of headlight mode.
  let cyan = albedo.b > albedo.r * 1.4 && albedo.g > albedo.r * 1.3;
  if (cyan) { return albedo * (1.45 + min(head, 1.0) * 0.6); }
  // Front lamps: rich golden-amber Ref-6 top brow + signal-orange hazard blinkers + crisp non-blown-out white DRLs/projectors.
  if (along > 0.35 && faceFwd > -0.5) {
    let amber = albedo.r > albedo.g * 1.38 && albedo.g > albedo.b * 2.0;
    if (amber) {
      let amp = max(min(head, 0.92), hazard * 4.5);
      if (amp <= 0.01) { return vec3f(0.0); }
      return vec3f(2.4, 0.72, 0.04) * amp;
    }
    return headLampGlow(head);
  }
  // Rear lamps: dedicated white reverse lenses, deep orange-amber hazard blinkers, inner reverse zone on red clusters when reversing, steady crimson tails, blazing crimson brakes.
  if (along < -0.35 && faceFwd < 0.5) {
    let whiteLens = albedo.g > albedo.r * 0.65 && albedo.b > albedo.r * 0.55;
    if (whiteLens) { return vec3f(0.95, 0.98, 1.0) * (rev * 7.6); }
    let amber = albedo.g > albedo.r * 0.25 && albedo.b < albedo.r * 0.25;
    if (amber) {
      let amp = max(min(head, 0.65), hazard * 4.8);
      if (amp <= 0.01) { return vec3f(0.0); }
      return vec3f(1.3, 0.10, 0.002) * amp;
    }
    // (Not the middle: a high brake lamp stays red.)
    if (rev > 0.05 && across > 0.25 && across < 0.62) { return vec3f(0.95, 0.98, 1.0) * (rev * 7.6); }
    return tailLampGlow(head, brake);
  }
  // Side-mirror amber hazard repeaters & side/roof marker lamps.
  if (hazard > 0.05 && albedo.r > albedo.g * 1.4 && albedo.g > albedo.b * 2.2) {
    return vec3f(1.3, 0.10, 0.002) * (hazard * 4.5);
  }
  if (head > 0.05) { return albedo * (1.8 * min(head, 1.0)); }
  return vec3f(0.0);
}
// A look's detail atlas (#257): the five parallel views a kept car was made from (its right and left sides, top, front
// and rear), each laid over the look's own box at four texels to one of its finest cells, so that a texel is where a
// cell is and nothing but the layer and the cell's size need be told. A face takes the view its smooth normal looks
// along (a square normal would change views at every step of a stair), blended where two views meet. A texel says how
// far it replaces the cells' own colour: wholly on a lamp, a grille, a badge, a handle, and on a pane where a cell that
// is not glass stands in the picture's glass; partly, darkening, on a seam in the paint; not at all on paint (the
// engine's own, which a repaint changes) and wheels. Kept premultiplied and as it is seen (sRGB), so that its edges
// blend without a dark fringe. Where its lamps and panes are is kept in the corner the views leave free, the whole
// layout again at a texel to a cell (sf/detail.mjs; red a lamp, green a pane, blue how far in the view first meets the
// look): a lamp shines where that says one is, as the picture draws it, a pane mirrors the street as the car's own
// glass does, and a view lies only on what it sees.
const DETAIL_LAYER = vec2f(1416.0, 1040.0);
const DETAIL_LAMPS = vec2f(1032.0, 656.0);
struct Detail { colour: vec4f, lamp: f32, pane: f32, band: f32 }
// One view at a place across it, and how far the view sees the face there (the fourth of what it gives back): a view
// is one picture of the whole car from one side, and lies only on what it shows, the first of the look it meets (kept
// in the blue of its map, in cells). Laid on by place alone it went through the car: the mirror's picture lay on the
// door behind the mirror too. (A face may lie a cell or two deeper than the view's first, its corners moved.)
fn detailView(at: vec2f, lo: vec2f, span: vec2f, layer: i32, dx: vec2f, dy: vec2f, deep: f32) -> array<vec4f, 2> {
  let q = lo + clamp(at, vec2f(0.5), span - 0.5);
  let lamps = DETAIL_LAMPS + (lo + clamp(at, vec2f(2.0), span - 2.0)) * 0.25;
  let what = textureSampleLevel(detailTex, detailSamp, lamps / DETAIL_LAYER, layer, 0.0);
  let seen = select(1.0 - smoothstep(3.5, 5.5, deep - what.b * 255.0), 1.0, u.detailSpan.w > 0.5);
  return array<vec4f, 2>(textureSampleGrad(detailTex, detailSamp, q / DETAIL_LAYER, layer, dx * u.textureScale / DETAIL_LAYER, dy * u.textureScale / DETAIL_LAYER), vec4f(what.r, what.g, 0.0, seen));
}
fn detailAt(tex: vec3f, own: vec3f, dx: vec3f, dy: vec3f) -> Detail {
  let code = u32(u.detail);
  let layer = i32(code >> 6u) - 1;
  let per = f32(code & 63u);
  let p = tex * per;
  let px = dx * per;
  let py = dy * per;
  let n = normalize(own);
  let w = vec4f(pow(abs(n.z), 6.0), pow(max(n.y, 0.0), 6.0), pow(max(n.x, 0.0), 6.0), pow(max(-n.x, 0.0), 6.0));
  let sum = w.x + w.y + w.z + w.w;
  if (sum < 0.0001) { return Detail(vec4f(0.0), 0.0, 0.0, 0.0); }
  // How deep the face lies in the look from each side, in its finest cells (four texels each).
  let fullSize = select(vec3f(u.midX, u.midY, u.midZ) * 2.0, u.detailSpan.xyz, u.detailSpan.x > 0.5);
  let far = fullSize * per;
  var got = vec4f(0.0);
  var what = vec2f(0.0);
  var all = 0.0;
  if (w.x > 0.02 * sum) { let v = detailView(p.xy, select(vec2f(0.0, 328.0), vec2f(0.0), n.z > 0.0), vec2f(1024.0, 320.0), layer, px.xy, py.xy, select(p.z, far.z - p.z, n.z > 0.0) * 0.25); let by = w.x * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  if (w.y > 0.02 * sum) { let v = detailView(p.xz, vec2f(0.0, 656.0), vec2f(1024.0, 384.0), layer, px.xz, py.xz, (far.y - p.y) * 0.25); let by = w.y * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  if (w.z > 0.02 * sum) { let v = detailView(p.zy, vec2f(1032.0, 0.0), vec2f(384.0, 320.0), layer, px.zy, py.zy, (far.x - p.x) * 0.25); let by = w.z * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  if (w.w > 0.02 * sum) { let v = detailView(p.zy, vec2f(1032.0, 328.0), vec2f(384.0, 320.0), layer, px.zy, py.zy, p.x * 0.25); let by = w.w * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  // (No view sees it: it is drawn as its cells are.)
  if (all < 0.02 * sum) { return Detail(vec4f(0.0), 0.0, 0.0, 0.0); }
  got /= all;
  what /= all;
  if (got.a < 0.004) { return Detail(vec4f(0.0), 0.0, 0.0, 0.0); }
  // Out of premultiplied sRGB into the light the picture is worked in. A pane's black band is told from the rest of
  // the pane by its green (sf/detail.mjs PANE and CLEAR: 10 and 50 of 255).
  let seen = got.rgb / got.a;
  return Detail(vec4f(pow(seen, vec3f(2.2)), got.a), what.x, what.y, clamp((0.196 - seen.g) / 0.157, 0.0, 1.0));
}
// How far a face of the car's own glass lies in the black band the picture has round its pane (0: clear glass). The
// band is drawn on the cells that are not glass too (fs), so that it is one band, its outer edge the picture's pane's
// and its inner edge the picture's too, over the stair where glass and what is not glass meet.
fn paneBand(in: Out, dx: vec3f, dy: vec3f) -> f32 {
  if (u.detail < 64.0 || in.hasSmooth == 0u) { return 0.0; }
  let dt = detailAt(in.tex, in.own, dx, dy);
  return dt.band * smoothstep(0.5, 0.9, dt.pane) * dt.colour.a;
}
fn segDist2(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let ab = b - a;
  let t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
  return length(p - (a + ab * t));
}
struct ProcBadge { hit: f32, albedo: vec3f, rough: f32 }
fn evalRichterRoundel(tex: vec3f, own: vec3f, dx: vec3f, dy: vec3f) -> ProcBadge {
  let code = u32(u.detail);
  let layer = i32(code >> 6u) - 1;
  let per = f32(code & 63u);
  let p = tex * per;
  let n = normalize(own);
  let isFront = n.x > 0.12;
  let isRear = n.x < -0.20;
  if (!isFront && !isRear) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  let slotX = select(1036, 1032, isFront);
  let m0 = textureLoad(detailTex, vec2i(slotX, 1038), layer, 0) * 255.0;
  if (m0.r < 0.5) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  let rad = max(m0.g * select(0.132, 0.162, isFront), 2.0);
  let m1 = textureLoad(detailTex, vec2i(slotX + 1, 1038), layer, 0) * 255.0;
  let m2 = textureLoad(detailTex, vec2i(slotX + 2, 1038), layer, 0) * 255.0;
  let m3 = textureLoad(detailTex, vec2i(slotX + 3, 1038), layer, 0) * 255.0;
  let bN2 = normalize(vec2f(m0.b / 255.0 * 2.0 - 1.0, m1.r / 255.0 * 2.0 - 1.0));
  let bN = vec3f(bN2.x, bN2.y, 0.0);
  if (dot(n, bN) < 0.22) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  let center = vec3f(round(m1.g) * 256.0 + round(m1.b), round(m2.r) * 256.0 + round(m2.g), round(m2.b) * 256.0 + round(m3.r));
  let d = p - center;
  if (abs(dot(d, bN)) > rad * 1.45) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  // Tangent plane basis: viewer looking at front sees -z on right, rear sees +z on right; v runs upward along hood/tailgate.
  let uAxis = vec3f(0.0, 0.0, select(1.0, -1.0, isFront));
  let vAxis = select(vec3f(bN2.y, -bN2.x, 0.0), vec3f(-bN2.y, bN2.x, 0.0), isFront);
  let cp = vec2f(dot(d, uAxis), dot(d, vAxis)) / rad;
  let cr = length(cp);
  let dpx = max(length(dx * per), length(dy * per)) / rad;
  let aa = clamp(dpx * 1.25, 0.010, 0.12);
  let outerMask = 1.0 - smoothstep(0.985 - aa, 0.985 + aa, cr);
  if (outerMask <= 0.001) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  // Richter seismograph roundel (matches engine/page/brands/richter-badge.webp):
  // chrome outer ring, dark gloss disc, blue upper arc, red lower arc, brushed-silver seismic needle across midline.
  let ang = atan2(cp.y, cp.x);
  let sheen = 0.5 + 0.5 * clamp((cp.x * 0.65 + cp.y * 0.90), -1.0, 1.0);
  let radialAniso = 0.65 + 0.35 * pow(abs(sin(ang * 2.0 + 0.62)), 1.6);
  var col = mix(vec3f(0.016, 0.020, 0.026), vec3f(0.075, 0.085, 0.100), sheen * 0.72);
  let arcBand = (1.0 - smoothstep(0.775 - aa, 0.775 + aa, cr)) * smoothstep(0.680 - aa, 0.680 + aa, cr);
  let blueArc = arcBand * smoothstep(0.12 - aa, 0.12 + aa, cp.y);
  let redArc = arcBand * smoothstep(0.12 - aa, 0.12 + aa, -cp.y);
  let blueCol = mix(vec3f(0.07, 0.30, 0.78), vec3f(0.24, 0.58, 0.96), sheen * 0.65 + radialAniso * 0.35);
  let redCol = mix(vec3f(0.48, 0.03, 0.04), vec3f(0.88, 0.11, 0.12), sheen * 0.55 + radialAniso * 0.45);
  col = mix(col, blueCol, blueArc);
  col = mix(col, redCol, redArc);
  var wd = segDist2(cp, vec2f(-0.80, 0.0), vec2f(-0.42, 0.0));
  wd = min(wd, segDist2(cp, vec2f(-0.42, 0.0), vec2f(-0.34, 0.14)));
  wd = min(wd, segDist2(cp, vec2f(-0.34, 0.14), vec2f(-0.26, -0.18)));
  wd = min(wd, segDist2(cp, vec2f(-0.26, -0.18), vec2f(-0.17, 0.28)));
  wd = min(wd, segDist2(cp, vec2f(-0.17, 0.28), vec2f(-0.08, -0.34)));
  wd = min(wd, segDist2(cp, vec2f(-0.08, -0.34), vec2f(0.00, 0.60)));
  wd = min(wd, segDist2(cp, vec2f(0.00, 0.60), vec2f(0.09, -0.56)));
  wd = min(wd, segDist2(cp, vec2f(0.09, -0.56), vec2f(0.18, 0.32)));
  wd = min(wd, segDist2(cp, vec2f(0.18, 0.32), vec2f(0.26, -0.20)));
  wd = min(wd, segDist2(cp, vec2f(0.26, -0.20), vec2f(0.34, 0.14)));
  wd = min(wd, segDist2(cp, vec2f(0.34, 0.14), vec2f(0.41, -0.06)));
  wd = min(wd, segDist2(cp, vec2f(0.41, -0.06), vec2f(0.46, 0.0)));
  wd = min(wd, segDist2(cp, vec2f(0.46, 0.0), vec2f(0.80, 0.0)));
  let wave = (1.0 - smoothstep(0.036 - aa, 0.036 + aa, wd)) * (1.0 - smoothstep(0.82 - aa, 0.82 + aa, cr));
  let ringOut = (1.0 - smoothstep(0.955 - aa, 0.955 + aa, cr)) * smoothstep(0.840 - aa, 0.840 + aa, cr);
  let chromeCol = mix(vec3f(0.62, 0.66, 0.72), vec3f(1.00, 1.00, 1.00), sheen * 0.60 + radialAniso * 0.40);
  let metalMask = max(ringOut, wave);
  col = mix(col, chromeCol, metalMask);
  let darkEdge = smoothstep(0.945 - aa, 0.975 + aa, cr);
  col = mix(col, vec3f(0.012, 0.014, 0.018), darkEdge * 0.92);
  return ProcBadge(outerMask, col, mix(0.13, 0.06, metalMask));
}
fn evalFrontProjectorGlow(tex: vec3f, own: vec3f) -> f32 {
  let code = u32(u.detail);
  let layer = i32(code >> 6u) - 1;
  let per = f32(code & 63u);
  let n = normalize(own);
  if (n.x < 0.25) { return 0.0; }
  let m0 = textureLoad(detailTex, vec2i(1040, 1038), layer, 0) * 255.0;
  if (m0.r < 0.5) { return 0.0; }
  let m1 = textureLoad(detailTex, vec2i(1041, 1038), layer, 0) * 255.0;
  let m2 = textureLoad(detailTex, vec2i(1042, 1038), layer, 0) * 255.0;
  let p = tex * per;
  let halfW = m0.g;
  let rx = max(m0.b * 0.25, 1.5);
  let ry = max(m1.r * 0.25, 1.5);
  let du = abs(p.z - halfW);
  let d1 = length(vec2f((du - m1.g) / rx, (p.y - m1.b) / ry));
  let d2 = length(vec2f((du - m2.r) / rx, (p.y - m2.g) / ry));
  let d = min(d1, d2);
  let core = 1.0 - smoothstep(0.32, 0.95, d);
  let halo = 1.0 - smoothstep(0.75, 1.48, d);
  return core * 0.85 + halo * 0.30;
}
fn materialFalseColour(stuff: u32) -> vec3f {
  switch (stuff) {
    case 1u: { return vec3f(0.28, 0.70, 0.24); }
    case 2u: { return vec3f(0.62, 0.44, 0.26); }
    case 3u: { return vec3f(0.54, 0.54, 0.58); }
    case 6u: { return vec3f(0.72, 0.50, 0.24); }
    case 7u: { return vec3f(0.76, 0.74, 0.70); }
    case 9u: { return vec3f(0.22, 0.68, 0.96); }
    case 11u: { return vec3f(0.06, 0.90, 0.80); }
    case 12u: { return vec3f(0.92, 0.20, 0.22); }
    case 14u: { return vec3f(0.62, 0.16, 0.74); }
    case 15u: { return vec3f(1.00, 0.84, 0.08); }
    default: { return vec3f(0.94, 0.52, 0.16); }
  }
}
fn atlasViewColour(own: vec3f) -> vec3f {
  let n = normalize(own);
  let wx = abs(n.x);
  let wy = max(n.y, 0.0);
  let wz = abs(n.z);
  if (wx >= wy && wx >= wz) {
    return select(vec3f(0.98, 0.54, 0.10), vec3f(0.95, 0.20, 0.16), n.x >= 0.0);
  }
  if (wy >= wz) {
    return vec3f(0.98, 0.86, 0.12);
  }
  return select(vec3f(0.18, 0.48, 0.98), vec3f(0.16, 0.86, 0.34), n.z >= 0.0);
}
fn pieceVel(in: Out) -> vec2f {
  if (u.hasPrevCam < 0.5) { return vec2f(0.0); }
  if (u.hasPrevObj < 0.5 || (u.ghost & 1) != 0 || in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) {
    return vec2f(2.0, 2.0);
  }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return prevUV - curUV;
}
struct PieceVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
`
}
