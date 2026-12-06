// Analytical sub-pixel surface shader for San Francisco's 583.8 m twin-bore Robert C. Levy Broadway Tunnel (#352).
// Guarded by a tight integer AABB check so it adds zero GPU cost anywhere else in the city.
// Uses exact integer-split world coordinates (matching marks.ts) for sub-millimetre precision at x ≈ 518,304:
// - Smooth analytical roadbed, curb, wall, arch, facade, wing-wall & retaining-wall normals + analytical tunnel AO
//   (eliminating voxel-step GTAO moire, sloped-floor lines, right-wall pleats, and arch speckles)
// - Sub-pixel anti-aliased interior & approach plaza lane markings (C1-tangent-matched to outer marks.bin)
// - Glossy running-bond 4"x8" cream glazed ceramic subway tiles with subtle kiln variation, grout, and dado trim
// - Crisp retroreflective 5x6 Highway Gothic "BROADWAY / TUNNEL" signage and sculpted patinated-bronze relief frieze

export const BROADWAY_WGSL = /* wgsl */ `
// The bores' glazed tile and crown strip (#704). Kept darker than the photos' white so the bore reads as tiled under the
// race's fixed exposure (no eye adaptation unless ?adapt=1; races run at night): at 0.8 albedo the first QA pass came
// out a white void. bay.rs broadway_tunnel_tile_constants_hold_the_tile_dark_enough reads these lines.
const BW_TILE_VAULT = vec3f(0.50, 0.495, 0.465);
const BW_TILE_DADO = vec3f(0.42, 0.37, 0.27);
const BW_TILE_DADO_LOW = vec3f(0.30, 0.265, 0.20);
const BW_TILE_STRIPE = vec3f(0.30, 0.085, 0.06);
const BW_TILE_ROUGH = 0.46;
const BW_STRIP_GAIN = 0.55;
// The crown strip's lens and steel channel half-widths (cells from the bore's axis): bay.rs BW_STRIP_HALF and its edge.
// The strip's LAMP cells are only its core (bay.rs BW_STRIP_CORE), so at every level of cells they lie inside the lens
// painted here, and the lens and channel edges are drawn where the ray meets the strip's underside, not by cell steps.
const BW_STRIP_LENS = 1.4;
const BW_STRIP_EDGE = 2.2;
// How far daylight reaches into the bores from each mouth (cells, e-fold). Past it a bore is lit by its own strip and
// lamps only: the march's open-sky and room-light ambient lit the tile 285 m in as brightly as a shaded street (#704).
const BW_DAYLIGHT_REACH = 60.0;
// The crown strip's light on the bore (its lining, road and kerbs), as a line source down the bore's axis: carried as
// the surface's glow (albedo x irradiance), so it reaches the whole 584 m evenly. The tunnel's point lamps (main.ts
// emitTunnelLights) are capped at a handful of extra lights 12 m apart and laid rings of light down the bore (#704).
const BW_STRIP_LIGHT = 27.0;
struct BwSurf {
  albedo: vec3f,
  n: vec3f,
  rough: f32,
  ao: f32,
  emit: f32,
  skipMarks: bool,
  smoothed: bool,
  // The share of the open sky's light (skylight, room light, sky reflections) that reaches the surface: 1 in the open.
  sky: f32,
}

fn bwHermite(t: f32, y0: f32, y1: f32, m0: f32, m1: f32, span: f32) -> f32 {
  let t2 = t * t;
  let t3 = t2 * t;
  return (2.0 * t3 - 3.0 * t2 + 1.0) * y0
    + (t3 - 2.0 * t2 + t) * (m0 * span)
    + (-2.0 * t3 + 3.0 * t2) * y1
    + (t3 - t2) * (m1 * span);
}

fn bwHermiteDeriv(t: f32, y0: f32, y1: f32, m0: f32, m1: f32, span: f32) -> f32 {
  let t2 = t * t;
  return ((6.0 * t2 - 6.0 * t) * y0
    + (3.0 * t2 - 4.0 * t + 1.0) * (m0 * span)
    + (-6.0 * t2 + 6.0 * t) * y1
    + (3.0 * t2 - 2.0 * t) * (m1 * span)) / span;
}

fn bwFloorY(d: f32) -> f32 {
  var y = 545.0;
  if (d <= 0.0) { y = 395.0; }
  else if (d < 550.0) { y = bwHermite(d / 550.0, 395.0, 393.0, 0.0, 0.0, 550.0); }
  else if (d < 1100.0) { y = bwHermite((d - 550.0) / 550.0, 393.0, 405.0, 0.0, 0.0315, 550.0); }
  else if (d < 5250.0) { y = 405.0 + (d - 1100.0) * 0.0315; }
  else if (d < 5838.302) { y = bwHermite((d - 5250.0) / 588.302, 535.725, 545.0, 0.0315, 0.0, 588.302); }
  return y;
}

fn bwFloorSlope(d: f32) -> f32 {
  var s = 0.0;
  if (d > 0.0 && d < 5838.302) {
    if (d < 550.0) { s = bwHermiteDeriv(d / 550.0, 395.0, 393.0, 0.0, 0.0, 550.0); }
    else if (d < 1100.0) { s = bwHermiteDeriv((d - 550.0) / 550.0, 393.0, 405.0, 0.0, 0.0315, 550.0); }
    else if (d < 5250.0) { s = 0.0315; }
    else { s = bwHermiteDeriv((d - 5250.0) / 588.302, 535.725, 545.0, 0.0315, 0.0, 588.302); }
  }
  return s;
}

// The West cut's road line and wall height past the portal (cells): bay.rs broadway_cut_road / broadway_cut_wall_top.
fn bwCutRoad(dw: f32) -> f32 {
  var y = 546.0;
  if (dw > 800.0) { y = 537.0 - (min(dw, 1400.0) - 800.0) * (17.0 / 600.0); }
  else if (dw > 300.0) { y = 546.0 - (dw - 300.0) * 0.018; }
  return y;
}

fn bwCutWallTop(dwIn: f32) -> f32 {
  let dw = clamp(dwIn, 0.0, 1400.0);
  var h = 64.0 - (dw - 800.0) * (34.0 / 600.0);
  if (dw <= 200.0) { h = 108.0 - dw * (15.0 / 200.0); }
  else if (dw <= 400.0) { h = 93.0 - (dw - 200.0) * (18.0 / 200.0); }
  else if (dw <= 800.0) { h = 75.0 - (dw - 400.0) * (11.0 / 400.0); }
  return floor(h);
}

// The floor a West cut surface stands on: the tunnel's own approach out to 24.5 m, then the measured road line.
fn bwCutFloor(d: f32) -> f32 {
  return select(floor(bwFloorY(d) + 0.5), floor(bwCutRoad(d - 5838.302) + 0.5), d - 5838.302 > 245.0);
}

fn bwMedianHalf(distOut: f32, baseHalf: f32) -> f32 {
  var mh = -1.0;
  if (distOut >= 0.0 && distOut <= 135.0) {
    mh = select(baseHalf * sqrt(max(135.0 - distOut, 0.0) / 25.0), baseHalf, distOut <= 110.0);
  }
  return mh;
}

// 5x6 uppercase Highway Gothic bitmap glyph lookup for "BROADWAY TUNNEL" highway portal sign (0=B..11=L).
// Uses a switch (no dynamically indexed local array) so Apple Metal AGX never emits thread-stack alloca trees (#431).
fn bwGlyphBits(idx: u32) -> u32 {
  var bits = 554189343u; // 11: L
  switch (min(idx, 11u)) {
    case 0u: { bits = 1025459774u; } // B
    case 1u: { bits = 1025462865u; } // R
    case 2u: { bits = 488162862u; }  // O
    case 3u: { bits = 488177201u; }  // A
    case 4u: { bits = 1025033790u; } // D
    case 5u: { bits = 588830577u; }  // W
    case 6u: { bits = 588583044u; }  // Y
    case 7u: { bits = 1044516996u; } // T
    case 8u: { bits = 588826158u; }  // U
    case 9u: { bits = 597347889u; }  // N
    case 10u: { bits = 1057964575u; } // E
    default: {}
  }
  return bits;
}

fn bwGlyphPx(ch: u32, fx: f32, fy: f32) -> f32 {
  let gx = i32(floor(fx * 5.0));
  let gy = i32(floor((1.0 - fy) * 6.0));
  var px = 0.0;
  if (gx >= 0 && gx < 5 && gy >= 0 && gy < 6) {
    let bit = u32((5 - gy) * 5 + (4 - gx));
    px = f32((bwGlyphBits(ch) >> bit) & 1u);
  }
  return px;
}

fn bwPortalWord(signX: f32, dy: f32, aa: f32) -> f32 {
  let e = clamp(aa * 0.42, 0.0, 0.35);
  var acc = 0.0;
  for (var sy = 0; sy < 2; sy++) {
    let oy = select(-e, e, sy == 1);
    let dyS = dy + oy;
    for (var sx = 0; sx < 2; sx++) {
      let ox = select(-e, e, sx == 1);
      let sxS = signX + ox;
      // Top row: BROADWAY (8 chars packed 4 bits each in 0x63543210u: B,R,O,A,D,W,A,Y).
      if (dyS >= 57.3 && dyS <= 59.9 && abs(sxS) <= 14.9) {
        let lx = sxS + 14.7;
        let ci = i32(floor(lx / 3.8));
        let u = (lx - f32(ci) * 3.8) / 2.8;
        let v = (dyS - 57.3) / 2.6;
        if (ci >= 0 && ci < 8 && u >= 0.0 && u <= 1.0 && v >= 0.0 && v <= 1.0) {
          let ch = (0x63543210u >> (u32(ci) * 4u)) & 15u;
          acc += bwGlyphPx(ch, u, v);
        }
      } else if (dyS >= 54.1 && dyS <= 56.7 && abs(sxS) <= 11.1) {
        // Bottom row: TUNNEL (6 chars packed 4 bits each in 0x00ba9987u: T,U,N,N,E,L).
        let lx = sxS + 10.9;
        let ci = i32(floor(lx / 3.8));
        let u = (lx - f32(ci) * 3.8) / 2.8;
        let v = (dyS - 54.1) / 2.6;
        if (ci >= 0 && ci < 6 && u >= 0.0 && u <= 1.0 && v >= 0.0 && v <= 1.0) {
          let ch = (0x00ba9987u >> (u32(ci) * 4u)) & 15u;
          acc += bwGlyphPx(ch, u, v);
        }
      }
    }
  }
  return acc * 0.25;
}

// "BROADWAY TUNNEL" in one line across the East headhouse's lintel (#704): 0.9 m letters on a 0.9 m pitch, centred on
// the mouth, \`x\` running left to right as the street sees the face (-w) and \`dy\` over the floor (cells).
fn bwLintelWord(x: f32, dy: f32, aa: f32) -> f32 {
  let e = clamp(aa * 0.42, 0.0, 0.6);
  var acc = 0.0;
  for (var sy = 0; sy < 2; sy++) {
    let ys = dy + select(-e, e, sy == 1);
    for (var sx = 0; sx < 2; sx++) {
      let lx = x + select(-e, e, sx == 1) + 67.5;
      let slot = i32(floor(lx / 9.0));
      let u = (lx - f32(slot) * 9.0) / 7.5;
      let v = (ys - 53.0) / 9.0;
      // Slots 0..7 BROADWAY (0x63543210u: B,R,O,A,D,W,A,Y), 8 the space, 9..14 TUNNEL (0x00ba9987u: T,U,N,N,E,L).
      if (slot >= 0 && slot < 15 && slot != 8 && u <= 1.0 && v >= 0.0 && v <= 1.0) {
        let ch = select((0x00ba9987u >> (u32(max(slot - 9, 0)) * 4u)) & 15u, (0x63543210u >> (u32(slot) * 4u)) & 15u, slot < 8);
        acc += bwGlyphPx(ch, u, v);
      }
    }
  }
  return acc * 0.25;
}

// The crown strip's light at a point of a bore, \`u\` cells out from its axis and \`h\` over its floor, facing \`n\`: an infinite
// line at the strip's underside (50.5 cells) facing down through a diffusing lens, cosine at both ends over the distance.
fn bwStripLight(u: f32, h: f32, n: vec3f, wSide: f32) -> f32 {
  let v = vec2f(-u, 50.5 - h);
  let r = max(length(v), 6.0);
  let nSec = vec2f(dot(n, vec3f(wSide * 0.1668122, 0.0, wSide * 0.9859887)), n.y);
  let cosR = max(dot(nSec, v) / r, 0.0);
  // The lens is a diffuser: it spills sideways onto the crown beside it, not only down.
  let cosE = 0.3 + 0.7 * max(v.y / r, 0.0);
  return BW_STRIP_LIGHT * cosR * cosE / r;
}

// Single-exit structure avoids 19 early struct-return exits inlined into litPrimary(), which triggered a 30–73 s
// Metal AGX CFG/register-allocation compile cliff in WebKit (#431).
fn bwSurface(
  albedoIn: vec3f,
  nIn: vec3f,
  stuff: u32,
  ro: vec3f,
  rd: vec3f,
  t: f32,
  wy: f32,
  hitLevel: u32,
) -> BwSurf {
  var res = BwSurf(albedoIn, nIn, 0.0, 1.0, 0.0, false, false, 1.0);
  if (t <= 3800.0) {
    let o = floor(ro);
    let wxI = i32(g.fog.w) + i32(o.x);
    let wzI = i32(g.fogTint.a) + i32(o.z);
    let lp = (ro - o) + rd * t;
    let atX = wxI + i32(floor(lp.x));
    let atZ = wzI + i32(floor(lp.z));
    if (atX >= 511000 && atX <= 518800 && atZ >= 664850 && atZ <= 666580) {
      let rx = f32(wxI - 518304) + lp.x;
      let rz = f32(wzI - 665182) + lp.z - 0.6;
      let d = rx * -0.9859887 + rz * 0.1668122;
      let w = rx * 0.1668122 + rz * 0.9859887;
      if (d >= -360.0 && d <= 7250.0 && abs(w) <= 125.0) {
        let fy = bwFloorY(d);
        let dy = wy - fy;
        let tB = clamp(d / 5838.302, 0.0, 1.0);
        let boreOff = 48.0 - 1.0 * tB;
        let boreHalf = 40.0 - 1.0 * tB;
        let uBore = abs(w) - boreOff;
        let lw = abs(uBore);

        let aa = max(g.pixel * max(t, 1.0), 0.025);
        let aaRoad = aa / max(abs(rd.y), 0.06);
        let white = looks.palette[2].rgb;
        let yellow = looks.palette[59].rgb;
        var done = false;
        // The ray along the tunnel's axes (cells of d and w per unit t), and the floor's cell (bay.rs floor_g).
        let rdD = rd.x * -0.9859887 + rd.z * 0.1668122;
        let rdW = rd.x * 0.1668122 + rd.z * 0.9859887;
        let fyCell = floor(fy + 0.5);

        // The bore's kerbs (bay.rs broadway_kerb_top): the wall's walkway and the pier's kerb, each a flat top met from
        // the road by a sloped lip. Their cells stair-step across the 9.6 degree skew, so which of road, lip and top a ray
        // meets is decided by where it meets that profile (in q, cells from the lip's toe toward the kerb), not by the
        // cell it hit, or the yellow edge saws against the road.
        var kerbCls = -1; // -1 away from the kerbs, 0 the road, 1 the lip, 2 the top
        var kerbQ = 0.0;
        let outerZone = uBore >= boreHalf - 12.5 && uBore < boreHalf - 0.3;
        let innerZone = uBore <= -boreHalf + 7.0 && uBore > -boreHalf + 0.3;
        if (d >= 10.0 && d <= 5828.3 && dy > -0.6 && dy < 7.5 && (outerZone || innerZone) && stuff == 7u) {
          let lipL = select(2.0, 3.0, outerZone);
          let lipR = select(3.0, 5.0, outerZone);
          let kQ = select(-1.0, 1.0, w >= 0.0) * rdW * select(-1.0, 1.0, outerZone);
          let q0 = select((-boreHalf + 5.0) - uBore, uBore - (boreHalf - 10.0), outerZone);
          // Over the road's surface, which follows the smooth grade (bay.rs's 2.5 cm ramps), not the floor's stepped cell.
          let h0 = wy - fy - 1.0;
          let kH = rd.y - bwFloorSlope(d) * rdD;
          kerbQ = q0;
          kerbCls = select(select(2, 1, q0 < lipL), 0, q0 < 0.0);
          if (kH < -1e-4) {
            let qf = q0 + kQ * (-h0 / kH);
            if (qf <= 0.0) {
              kerbCls = 0;
              kerbQ = qf;
            } else {
              let m = lipR / lipL;
              let den = kH - m * kQ;
              if (abs(den) > 1e-5) {
                kerbQ = q0 + kQ * (-(h0 - m * q0) / den);
                kerbCls = select(2, 1, kerbQ < lipL);
                // On the top, where the ray meets the top's own plane.
                if (kerbCls == 2) { kerbQ = q0 + kQ * ((lipR - h0) / kH); }
              }
            }
          }
        }

        // 1. East & West Approach Plazas: suppress misaligned marks.bin and paint C1-tangent-matched 4-lane striping + gore.
        let onEastPlaza = d >= -310.0 && d <= 2.0 && abs(w) < 90.0;
        let onWestPlaza = d >= 5836.0 && d <= 6170.0 && abs(w) < 80.5;
        if ((onEastPlaza || onWestPlaza) && stuff == 6u && dy >= -10.0 && dy <= 5.0) {
          res.skipMarks = true;
          res.n = vec3f(0.0, 1.0, 0.0);
          res.smoothed = true;
          res.ao = 0.94;
          let distOut = select(d - 5838.302, -d, onEastPlaza);
          let endDist = select(331.7, 310.0, onEastPlaza);
          let outerW = select(-28.28, -52.46, onEastPlaza);
          let outerSlope = select(-0.00605, -0.13041, onEastPlaza);
          let medBase = 8.0;
          let span = endDist - 145.0;
          let ht = clamp((distOut - 145.0) / span, 0.0, 1.0);
          let centerW = select(0.0, bwHermite(ht, 0.0, outerW, 0.0, outerSlope, span), distOut > 145.0);
          let ease = smoothstep(145.0, endDist, distOut);

          var c = mix(albedoIn, vec3f(0.066, 0.067, 0.071), 0.55);
          let driveMid = boreOff - 2.0;
          let wbLane = mix(-driveMid, centerW - 22.0, ease);
          let ebLane = mix(driveMid, centerW + 22.0, ease);
          let wear = exp(-pow((w - (wbLane - 14.0)) / 6.0, 2.0))
            + exp(-pow((w - (wbLane + 14.0)) / 6.0, 2.0))
            + exp(-pow((w - (ebLane - 14.0)) / 6.0, 2.0))
            + exp(-pow((w - (ebLane + 14.0)) / 6.0, 2.0));
          c *= 1.0 - 0.22 * clamp(wear, 0.0, 1.0);

          // Double yellow centerline smoothly C1-joining outer marks.bin into the V-gore & central dividing median.
          if (distOut > 170.0) {
            c = mix(c, yellow, markBoth(w - centerW, 0.5, 1.65, aa));
          } else if (distOut > 134.0) {
            let gt = clamp((distOut - 134.0) / 36.0, 0.0, 1.0);
            let goreH = mix(medBase + 1.2, 1.65, gt);
            let rw = abs(w - centerW);
            let border = markBand(rw, goreH - 1.15, goreH + 0.15, aa);
            let insideGore = markBand(rw, 0.0, goreH - 0.8, aa);
            let chev = markPeriodic(distOut + rw * 1.15, 14.0, 4.0, aaRoad);
            c = mix(c, yellow, clamp(border + insideGore * chev * 0.9, 0.0, 1.0));
          } else {
            let mh = max(bwMedianHalf(distOut, medBase), 0.0);
            c = mix(c, yellow, markBoth(w, mh + 0.5, mh + 1.75, aa));
          }

          // Crisp dashed white 2-lane dividers guiding traffic into North (WB) and South (EB) bores.
          let dashMask = markPeriodic(distOut, 96.0, 30.0, aaRoad);
          let wbDash = markBand(w, wbLane - 0.55, wbLane + 0.55, aa) * dashMask;
          let ebDash = markBand(w, ebLane - 0.55, ebLane + 0.55, aa) * dashMask;
          c = mix(c, white, clamp(wbDash + ebDash, 0.0, 1.0));

          // White outer edge lines connecting straight into each bore's outer white stripe.
          let edgeW = select(77.8, 79.8, onEastPlaza);
          if (distOut <= 245.0) {
            c = mix(c, white, markBoth(w, edgeW - 1.2, edgeW, aa));
          }
          res.albedo = c;
          done = true;
        }

        // 2. Interior Tunnel Roadbed (d in 0..5838.3): smooth analytical slope normal + soft curb AO + razor-sharp 3.3 m lane lines.
        if (!done && d >= -1.0 && d <= 5839.3 && stuff == 7u && dy >= -0.4 && dy <= select(1.8, 3.6, kerbCls == 0)
            && (kerbCls == 0 || (kerbCls < 0 && uBore > -boreHalf + 4.67 && uBore < boreHalf - 9.7))) {
          let mSlope = bwFloorSlope(d);
          res.n = normalize(vec3f(-mSlope * -0.9859887, 1.0, -mSlope * 0.1668122));
          res.smoothed = true;
          let distCurb = min(uBore - (-boreHalf + 5.0), (boreHalf - 10.0) - uBore);
          res.ao = mix(0.72, 0.96, smoothstep(0.0, 4.5, distCurb));
          var c = vec3f(0.068, 0.069, 0.073);
          let grain = (noise2(vec2f(d * 1.7, w * 1.7)) - 0.5) * 0.012;
          let trackL = exp(-pow((uBore + 18.5) / 6.0, 2.0));
          let trackR = exp(-pow((uBore - 14.5) / 6.0, 2.0));
          c = max(c + vec3f(grain), vec3f(0.02)) * (1.0 - 0.25 * clamp(trackL + trackR, 0.0, 1.0));
          let joint = markPeriodic(d, 60.0, 0.32, aaRoad);
          c *= 1.0 - 0.22 * joint;
          let yEdge = markBand(uBore, -boreHalf + 5.8, -boreHalf + 7.0, aa);
          let wEdge = markBand(uBore, boreHalf - 12.2, boreHalf - 11.0, aa);
          let cDash = markBand(uBore, -2.55, -1.45, aa) * markPeriodic(d, 120.0, 36.0, aaRoad);
          let stud = markBand(uBore, -2.35, -1.65, aa) * markPeriodic(d + 42.0, 120.0, 1.4, aaRoad);
          c = mix(c, yellow, yEdge);
          c = mix(c, white, clamp(wEdge + cDash, 0.0, 1.0));
          c = mix(c, vec3f(0.95, 0.92, 0.80), stud * 0.75);
          res.albedo = c;
          res.rough = 0.78;
          res.emit = select(0.0, bwStripLight(uBore, max(dy, 0.0), res.n, select(-1.0, 1.0, w >= 0.0)), d >= 14.0 && d <= 5824.3);
          done = true;
        }

        // 2b. The kerbs' lips and tops (kerbCls above): the bore's own axes for their normals, and colours set here rather
        // than taken from each cell's paint, whose per-cell variation read as white specks on the walkway.
        if (!done && kerbCls >= 1) {
          let mSlope = bwFloorSlope(d);
          let wSide = select(-1.0, 1.0, w >= 0.0);
          let lat = vec3f(wSide * 0.1668122, 0.0, wSide * 0.9859887); // toward the outer wall
          let up = normalize(vec3f(-mSlope * -0.9859887, 1.0, -mSlope * 0.1668122));
          // The lips rise 50 cm over 30 cm (walkway) and 30 cm over 20 cm (kerb), facing the road.
          res.n = select(up, normalize(up + lat * select(1.5, -5.0 / 3.0, outerZone)), kerbCls == 1);
          res.ao = select(0.88, mix(0.78, 0.9, clamp(kerbQ / 3.0, 0.0, 1.0)), kerbCls == 1);
          res.smoothed = true;
          // The yellow safety edge: the lip and the first 14 cm (walkway) or 12 cm (kerb) of the top.
          let edge = 1.0 - smoothstep(-aa, aa, kerbQ - select(3.2, 4.4, outerZone));
          let grain = (noise2(vec2f(d * 0.31, kerbQ * 0.9)) - 0.5) * 0.03;
          let concrete = select(vec3f(0.40, 0.395, 0.38), vec3f(0.45, 0.445, 0.43), outerZone);
          let joint = markPeriodic(d, 60.0, 0.25, aa / max(abs(dot(res.n, rd)), 0.05));
          res.albedo = max(mix(concrete, looks.palette[59].rgb * 0.82, edge) + vec3f(grain), vec3f(0.05)) * (1.0 - 0.14 * joint);
          res.rough = 0.82;
          res.emit = select(0.0, bwStripLight(uBore, max(dy, 0.0), res.n, wSide), d >= 14.0 && d <= 5824.3);
          done = true;
        }

        // 3. West Portal facade: green "BROADWAY / TUNNEL" sign and concrete masonry face.
        let onWestFace = d >= 5837.4 && d <= 5840.9;
        if (!done && onWestFace) {
          let faceN = vec3f(0.9859887, 0.0, -0.1668122) * -1.0;
          let facingOut = abs(nIn.y) < 0.5 && dot(nIn, faceN) > 0.05;
          let pH = 87.0;
          if (facingOut) {
            if (stuff == 12u && abs(w) <= 26.4 && dy >= 52.8 && dy <= 61.2) {
              res.n = faceN;
              res.smoothed = true;
              res.ao = 0.96;
              let signX = w;
              var c = vec3f(0.018, 0.145, 0.062);
              let bX = markBoth(signX, 24.4, 25.1, aa) * markBand(dy, 53.5, 60.5, aa);
              let bY = (markBand(dy, 53.5, 54.0, aa) + markBand(dy, 60.0, 60.5, aa)) * markBand(abs(signX), 0.0, 25.1, aa);
              let glyph = bwPortalWord(signX, dy, aa);
              let ink = clamp(bX + bY + glyph, 0.0, 1.0);
              c = mix(c, vec3f(0.96, 0.97, 0.94), ink);
              res.albedo = c;
              res.rough = 0.38;
              res.emit = ink * 0.42 * clamp(g.weather.z * 1.4, 0.0, 1.0);
              done = true;
            } else if (stuff == 7u && abs(w) <= 108.0 && dy >= 0.0 && dy <= pH) {
              res.n = faceN;
              res.smoothed = true;
              res.ao = 0.92;
              let courseH = markPeriodic(dy, 8.0, 0.18, aa);
              let jointV = markPeriodic(abs(w), 16.0, 0.16, aa) * (1.0 - smoothstep(250.0, 750.0, t));
              let micro = (noise2(vec2f(w * 0.35, dy * 0.35)) - 0.5) * 0.026;
              let baseC = mix(albedoIn, vec3f(0.42, 0.415, 0.402), 0.72);
              res.albedo = max(baseC + vec3f(micro), vec3f(0.08)) * (1.0 - 0.12 * courseH - 0.07 * jointV);
              res.rough = 0.84;
              done = true;
            }
          }
        }

        // 3m. Where the East mouth meets the bores (bay.rs: the rectangular mouth to d = 14, each bore's horseshoe past it).
        // The end plane is skewed 9.6 degrees to the cells, so its cells stair-step both across the skew and round each
        // vault's curve, and from the street they read as rows of teeth under the lintel. Which surface a ray truly meets
        // there is decided where it crosses the plane d = 14, not by the cell it hit: outside both horseshoes it is the
        // end face (the headhouse's concrete, facing the street), above the mouth's top the lintel's soffit, and inside a
        // horseshoe the vault behind (a cell of the end plane standing into the opening is shaded as that vault).
        let pier = d >= 8.4 && d < 13.5 && abs(w) <= 8.8 && dy < 51.0;
        var endFace = false;
        var endSoffit = false;
        var endOpen = false;
        if (d > 10.0 && d < 18.5 && abs(w) < 90.0 && dy > 18.0 && dy < 54.0 && rdD > 0.02 && !pier) {
          let tc = (14.0 - d) / rdD;
          if (t + tc > 0.0) {
            let wc = w + rdW * tc;
            // The crossing's height over the floor as bay.rs counts it (a cell's centre: 0.5 over its low face).
            let yc = wy + rd.y * tc - fyCell - 0.5;
            if (yc >= 50.5) {
              endSoffit = true;
            } else if (abs(wc) < 88.0 && yc > 20.5) {
              let rxc = abs(abs(wc) - 47.998) / 39.998;
              let ryc = (yc - 20.0) / 32.0;
              if (rxc * rxc + ryc * ryc < 1.0) { endOpen = d < 14.6; } else { endFace = true; }
            }
          }
        }

        // 3a. East Portal headhouse (bay.rs broadway_east_headhouse): weathered board-formed concrete, a deep lintel over
        // the mouth carrying the tunnel's name, a relief band, and a tall band of dark glazing between proud vertical fins.
        // Every face is snapped to the tunnel's own axes so the 9.6 degree skew to the cell grid never shows as pleats.
        // The pier between the two bores and the bores' end face just inside the mouth are the same concrete.
        let faceN = vec3f(0.9859887, 0.0, -0.1668122);
        let sideN = vec3f(0.1668122, 0.0, 0.9859887);
        let inMouth = abs(w) < 88.0 && dy < 50.6 && d > -4.4;
        if (!done && !endOpen && d >= -5.0 && d <= 62.0 && abs(w) <= 112.6 && dy >= 0.4 && dy <= 184.6
            && (endFace || endSoffit || pier || ((stuff == 7u || stuff == 11u || stuff == 12u) && !inMouth && !(d > 13.5 && abs(w) < 98.5 && dy < 56.0)))) {
          var n = nIn;
          if (endFace) {
            n = faceN;
          } else if (endSoffit) {
            n = vec3f(0.0, -1.0, 0.0);
          } else if (pier && abs(nIn.y) < 0.5) {
            // The pier's nose faces the street at d = 9; its sides face each bore at |w| = 8.
            n = select(sideN * sign(w), faceN, d - 9.0 < 8.0 - abs(w));
          } else if (abs(nIn.y) < 0.5) {
            let a = dot(nIn, faceN);
            let b = dot(nIn, sideN);
            n = select(sideN * sign(b), faceN * sign(a), abs(a) >= abs(b));
          } else {
            n = vec3f(0.0, sign(nIn.y), 0.0);
          }
          res.n = n;
          res.smoothed = true;
          let aw = abs(w);
          let stain = noise2(vec2f(w * 0.9, dy * 0.045)) * 0.7 + noise2(vec2f(w * 0.08, dy * 0.08)) * 0.3;
          let board = markPeriodic(dy, 6.0, 0.12, aa) * (1.0 - smoothstep(200.0, 700.0, t));
          var c = vec3f(0.53, 0.51, 0.475) * (0.95 + 0.08 * stain) * (1.0 - 0.08 * board);
          var ao = 0.92;
          var rough = 0.86;
          if (endFace || pier) {
            ao = select(0.84, 0.80, pier && abs(n.y) < 0.5 && dot(n, faceN) < 0.5);
          } else if (endSoffit || nIn.y < -0.5) {
            // Soffits: the mouth's ceiling under the lintel and the fins' undersides.
            c *= 0.55;
            ao = 0.70;
          } else if (stuff == 11u) {
            c = vec3f(0.035, 0.045, 0.06);
            rough = 0.12;
            ao = 0.80;
          } else if (stuff == 12u) {
            c = vec3f(0.10, 0.10, 0.11);
            rough = 0.40;
            ao = 0.80;
          } else if (aw <= 92.4 && dy > 62.6 && dy <= 90.4) {
            // The relief band: one framed, sunk panel under each window bay, its face carved in shallow vertical flutes.
            let bayW = 176.0 / 13.0;
            let u = (w + 88.0) - floor((w + 88.0) / bayW) * bayW;
            let frameU = markBand(u, 0.0, 1.1, aa) + markBand(u, bayW - 1.1, bayW, aa);
            let frameV = markBand(dy, 62.6, 64.2, aa) + markBand(dy, 88.8, 90.4, aa);
            let flute = 0.5 + 0.5 * cos((u - 1.1) / (bayW - 2.2) * 6.2832 * 4.0);
            c = vec3f(0.47, 0.462, 0.44) * (0.93 + 0.07 * flute);
            c = mix(c, vec3f(0.33, 0.325, 0.31), clamp(frameU + frameV, 0.0, 1.0));
            ao = 0.88;
          } else if (aw <= 92.4 && dy > 50.4 && dy <= 63.0) {
            c *= 1.06;
            // The name across the lintel's face: dark cast-bronze letters, as the old portal's sign had it.
            if (dot(n, faceN) > 0.9 && d < -3.0 && aw <= 70.0) {
              let ink = bwLintelWord(-w, dy, aa);
              c = mix(c, vec3f(0.085, 0.068, 0.048), ink);
              rough = mix(rough, 0.38, ink);
            }
          } else if (dy >= 182.0) {
            c = vec3f(0.62, 0.61, 0.58);
          }
          if (aw <= 88.4 && dy > 94.6 && dy < 170.4 && stuff == 7u && d > 0.5) {
            c *= 0.30; // the dark room behind the glass
            ao = 0.6;
          }
          res.albedo = c;
          res.ao = ao;
          res.rough = rough;
          done = true;
        }

        // 3b. Smooth Curved Arch Barrel inside the West Portal mouth (d_face in -2.2..14.5): eliminates arch stippling.
        let inWestArch = d >= 5823.8 && d <= 5840.5;
        if (!done && inWestArch && stuff == 7u && dy >= 24.0 && dy <= 52.0) {
          let rxA = lw / boreHalf;
          let ryA = max(dy - 28.0, 0.0) / 20.0;
          let r2A = rxA * rxA + ryA * ryA;
          if (r2A >= 0.82 && r2A <= 1.28) {
            let wSide = select(-1.0, 1.0, w >= 0.0);
            let radW = -wSide * sign(uBore) * (rxA / boreHalf);
            let radY = -(ryA / 20.0);
            let nArch = normalize(vec3f(radW * 0.1668122, radY, radW * 0.9859887));
            if (dot(nIn, nArch) > 0.05) {
              res.n = nArch;
              res.smoothed = true;
              res.ao = 0.88;
              let micro = (noise2(vec2f(d * 0.4, dy * 0.4)) - 0.5) * 0.025;
              res.albedo = max(albedoIn + vec3f(micro), vec3f(0.08));
              res.rough = 0.84;
              done = true;
            }
          }
        }

        // 3c. The crown light strip: a lens in a steel channel hung under each bore's crown, its underside at the cell height
        // 50.5 over the floor. Lens, channel and the tile beside it are told apart where the ray meets that underside, so
        // the strip reads as one straight line at any distance instead of the cells' steps across the 9.6 degree skew.
        // The lens's glow is albedo x glow: its albedo here sets how bright the pipe reads.
        var besideStrip = false;
        if (!done && d >= 14.0 && d <= 5824.3 && lw <= 3.4 && dy >= 47.0 && (stuff == 15u || stuff == 12u || stuff == 9u)) {
          var lwu = lw;
          if (rd.y > 1e-4) {
            // The strip's cells step up a cell with the floor's grade every 3.2 m; the smooth floor line keeps it straight.
            let tu = (fy + 51.0 - wy) / rd.y;
            lwu = abs(abs(w + rdW * tu) - boreOff);
          }
          if (lwu <= BW_STRIP_EDGE) {
            res.n = vec3f(0.0, -1.0, 0.0);
            res.smoothed = true;
            res.ao = 1.0;
            if (lwu <= BW_STRIP_LENS) {
              let lens = looks.palette[46].rgb * BW_STRIP_GAIN;
              res.albedo = select(lens, albedoIn * BW_STRIP_GAIN, stuff == 15u);
              // A channel or tile cell under the lens glows as the lens's own LAMP cells do (their glow, and the night lift).
              if (stuff != 15u) { res.emit = looks.material[15].glow + 3.3 * g.weather.z / max(dot(lens, vec3f(0.333)), 0.05); }
            } else {
              res.albedo = vec3f(0.28, 0.285, 0.29);
              res.rough = 0.45;
            }
            done = true;
          } else if (stuff != 9u) {
            besideStrip = true;
          }
        }

        // 4. Inside the bores (d in 14..5824): the horseshoe lining (bay.rs broadway_vault_r2: vertical to the springline at
        // 2.0 m, then a half-ellipse to the crown at 5.2 m) with its analytical normal, so the 10 cm steps of the vault never
        // show, and glazed tile laid in rows along the arc: a grime band at the kerbs, the buff dado to car height under
        // a dark red pinstripe, and pale tile over the walls and vault that catches the crown strip as one long highlight.
        if (!done && (d >= 14.0 || endOpen) && d <= 5824.3 && (stuff == 9u || stuff == 7u || besideStrip) && dy >= 3.2 && dy <= 52.6 && lw < boreHalf + 1.6) {
          let cd = floor((d + 450.0) / 900.0) * 900.0;
          let nearDoor = d >= 600.0 && d <= 5238.0 && uBore < 0.0 && abs(d - cd) <= 13.2 && dy <= 28.5;
          let spring = 20.0;
          let rise = 32.0;
          let rx = lw / boreHalf;
          let ry = max(dy - spring, 0.0) / rise;
          let r = sqrt(rx * rx + ry * ry);
          if (!nearDoor && r >= 0.9 && r <= 1.12) {
            // Shade where the ray meets the analytic lining, not at the cell it hit: the lining's cells step a cell with
            // the floor's grade every 3.2 m and round the curve, and a pattern or normal read off those steps zigzags on
            // the vault and stacks into rings round the bore's far end.
            let kU = select(-1.0, 1.0, w >= 0.0) * rdW;
            let kH = rd.y - bwFloorSlope(d) * rdD;
            var dt = 0.0;
            if (dy > spring) {
              let ib = 1.0 / (boreHalf * boreHalf);
              let ir = 1.0 / (rise * rise);
              let h0 = dy - spring;
              let kA = kU * kU * ib + kH * kH * ir;
              let kB = 2.0 * (uBore * kU * ib + h0 * kH * ir);
              let kC = uBore * uBore * ib + h0 * h0 * ir - 1.0;
              let disc = kB * kB - 4.0 * kA * kC;
              if (kA > 1e-8 && disc >= 0.0) { dt = (-kB + sqrt(disc)) / (2.0 * kA); }
            } else if (abs(kU) > 1e-4) {
              dt = (sign(uBore) * boreHalf - uBore) / kU;
            }
            dt = clamp(dt, -2.5, 2.5);
            let dP = d + rdD * dt;
            let uP = uBore + kU * dt;
            let dyP = dy + kH * dt;
            let rxP = abs(uP) / boreHalf;
            let ryP = max(dyP - spring, 0.0) / rise;
            let wSide = select(-1.0, 1.0, w >= 0.0);
            let inDir = select(-1.0, 1.0, uBore < 0.0);
            let gl = rxP / boreHalf;
            let gy = ryP / rise;
            let lat = wSide * inDir * gl;
            let nV = normalize(vec3f(lat * 0.1668122, -gy, lat * 0.9859887));
            if (dot(nIn, nV) > -0.2) {
              res.n = nV;
              res.smoothed = true;
              // Arc length up the lining from the floor (cells), so tile rows stay even over the vault.
              let phi = atan2(ryP, max(rxP, 1e-3));
              let s = select(dyP, spring + phi * 0.5 * (boreHalf + rise), dyP > spring);
              let tileRow = floor(s);
              let stagger = (tileRow - 2.0 * floor(tileRow * 0.5)) * 1.0;
              let tileCol = floor((dP + stagger) * 0.5);
              let fade = 1.0 - smoothstep(220.0, 750.0, t);
              let kiln = (wallHash(vec2f(tileCol, tileRow), 1952u) - 0.5) * 0.035 * fade;
              // Down the bore the lining is seen edge-on: a pixel spans far more of d than of the arc, so everything
              // that repeats along d takes that footprint, or the 6 m ring joints alias into rings round the far end.
              let aaD = aa / max(abs(dot(nV, rd)), 0.04);
              let grout = clamp(markPeriodic(s, 1.0, 0.06, aa) + markPeriodic(dP + stagger, 2.0, 0.05, aaD) * 0.6, 0.0, 1.0) * fade;
              let ring = markPeriodic(dP, 60.0, 0.22, aaD);
              var c = BW_TILE_VAULT;
              if (s < 15.0) {
                c = mix(BW_TILE_DADO_LOW, BW_TILE_DADO, smoothstep(4.0, 11.0, s));
              }
              c = c + vec3f(kiln, kiln * 0.95, kiln * 0.85);
              c = mix(c, c * 0.55, grout * 0.7);
              c = mix(c, BW_TILE_STRIPE, markBand(s, 15.0, 15.7, aa));
              c = mix(c, vec3f(0.16, 0.15, 0.135), markBand(s, 2.0, 4.6, aa));
              c *= 1.0 - 0.22 * ring;
              res.albedo = c;
              res.rough = select(BW_TILE_ROUGH, BW_TILE_ROUGH + 0.1, s < 15.0);
              res.ao = mix(0.78, 1.0, smoothstep(4.0, 14.0, dyP));
              res.emit = bwStripLight(uP, dyP, nV, wSide);
              done = true;
            }
          }
        }

        // 6. Exterior East Portal Wing-Walls, West Portal Cut Retaining Walls & Central Medians (zero moire on both sides).
        if (!done && (d < -2.0 || d > 5840.0)) {
          let wSide = select(-1.0, 1.0, w >= 0.0);
          if (d >= -118.0 && d <= -2.0 && stuff == 7u && abs(w) >= 87.0 && abs(w) <= 107.5 && dy >= 0.2 && dy <= 20.0) {
            // East Portal architectural concrete wing-walls & outer sidewalk curbs.
            let nInW = vec3f(-wSide * 0.1668122, 0.0, -wSide * 0.9859887);
            if (nIn.y > 0.5) {
              res.n = vec3f(0.0, 1.0, 0.0);
              res.smoothed = true;
              res.ao = 0.92;
            } else if (abs(nIn.y) < 0.5 && abs(dot(nIn, nInW)) > 0.05) {
              res.n = select(-nInW, nInW, dot(nIn, nInW) > 0.0);
              res.smoothed = true;
              res.ao = mix(0.80, 0.93, smoothstep(1.0, 8.0, dy));
            }
            let joint = markPeriodic(-d, 30.0, 0.22, aa);
            let micro = (noise2(vec2f(d * 0.3, dy * 0.3)) - 0.5) * 0.024;
            // The sidewalk's top and its yellow kerb edge (bay.rs: grey(3) and colour(4, 3)), not each cell's speckled paint.
            let walkTop = select(vec3f(0.46, 0.455, 0.44), looks.palette[59].rgb * 0.82, abs(w) <= 89.4);
            let baseW = select(vec3f(0.41, 0.405, 0.392), walkTop, dy <= 5.4 && abs(w) < 90.5);
            res.albedo = max(baseW + vec3f(micro), vec3f(0.08)) * (1.0 - 0.12 * joint);
            res.rough = 0.84;
            done = true;
          } else if (d > 5840.0 && d <= 7238.302 && stuff == 7u && abs(w) >= 78.2 && abs(w) <= 112.6
              && wy - bwCutFloor(d) >= 0.2 && wy - bwCutFloor(d) <= 112.0) {
            // West Portal cut: smooth vertical poured-concrete retaining walls with form-tie lines and panel joints, the
            // raised walkways at their feet, a pale coping following the banks' top (bay.rs broadway_cut_wall_top).
            let dy = wy - bwCutFloor(d);
            let nRet = vec3f(-wSide * 0.1668122, 0.0, -wSide * 0.9859887);
            if (nIn.y > 0.5) {
              res.n = vec3f(0.0, 1.0, 0.0);
              res.smoothed = true;
              res.ao = 0.92;
            } else if (abs(nIn.y) < 0.5 && dot(nIn, nRet) > 0.05) {
              res.n = nRet;
              res.smoothed = true;
              res.ao = mix(0.78, 0.95, smoothstep(3.0, 20.0, dy));
            }
            let formH = markPeriodic(dy, 8.0, 0.14, aa) * (1.0 - smoothstep(300.0, 900.0, t));
            // Poured in 3 m panels: a recessed joint between each, and each pour a slightly different grey.
            let panel = floor((d - 5838.302) / 30.0);
            let pour = (wallHash(vec2f(panel, wSide), 1952u) - 0.5) * 0.10;
            let joint = markPeriodic(d - 5838.302, 30.0, 0.45, aa);
            let micro = (noise2(vec2f(d * 0.22, dy * 0.22)) - 0.5) * 0.028 + (noise2(vec2f(d * 0.06, dy * 0.06)) - 0.5) * 0.032;
            let isWalk = dy <= 6.4 && abs(w) < 86.0;
            let isCoping = dy >= bwCutWallTop(d - 5838.302) - 3.5;
            let streak = noise2(vec2f(d * 0.8, dy * 0.03)) * 0.05;
            let baseC = select(select(vec3f(0.47, 0.465, 0.45) * (1.0 + pour) - vec3f(streak), vec3f(0.56, 0.555, 0.54), isCoping), vec3f(0.46, 0.455, 0.44), isWalk);
            res.albedo = max(baseC + vec3f(micro), vec3f(0.08)) * (1.0 - 0.10 * formH - 0.38 * joint);
            res.rough = 0.85;
            done = true;
          } else {
            // Raised central concrete median islands (smooth sides + clean top).
            let distOut = select(d - 5838.302, -d, d < 0.0);
            if (distOut <= 136.0 && abs(w) <= 9.5 && stuff == 7u && dy >= 0.2 && dy <= 4.2) {
              let nOut = vec3f(wSide * 0.1668122, 0.0, wSide * 0.9859887);
              if (nIn.y > 0.5) {
                res.n = vec3f(0.0, 1.0, 0.0);
                res.smoothed = true;
                res.ao = 0.92;
              } else if (abs(nIn.y) < 0.5 && dot(nIn, nOut) > 0.05) {
                res.n = nOut;
                res.smoothed = true;
                res.ao = 0.86;
              }
              res.rough = 0.82;
              done = true;
            }
          }
        }

        // Under cover (the East mouth, the bores, the West mouth), only a few metres of the open sky's light get in.
        if (d > -4.5 && d < 5838.302 && dy < 56.0 && (lw < boreHalf + 2.0 || (d < 14.0 && abs(w) < 89.0 && dy < 51.5))) {
          res.sky = exp(-min(d + 4.5, 5838.302 - d) / BW_DAYLIGHT_REACH);
        }
      }
    }
  }
  return res;
}
`
