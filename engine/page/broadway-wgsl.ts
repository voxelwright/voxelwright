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
struct BwSurf {
  albedo: vec3f,
  n: vec3f,
  rough: f32,
  ao: f32,
  emit: f32,
  skipMarks: bool,
  smoothed: bool,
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
  var res = BwSurf(albedoIn, nIn, 0.0, 1.0, 0.0, false, false);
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
        if (!done && d >= -1.0 && d <= 5839.3 && stuff == 7u && dy >= -0.4 && dy <= 1.8 && uBore > -boreHalf + 2.6 && uBore < boreHalf - 6.6) {
          let mSlope = bwFloorSlope(d);
          res.n = normalize(vec3f(-mSlope * -0.9859887, 1.0, -mSlope * 0.1668122));
          res.smoothed = true;
          let distCurb = min(uBore - (-boreHalf + 3.0), (boreHalf - 7.0) - uBore);
          res.ao = mix(0.72, 0.96, smoothstep(0.0, 4.5, distCurb));
          var c = vec3f(0.068, 0.069, 0.073);
          let grain = (noise2(vec2f(d * 1.7, w * 1.7)) - 0.5) * 0.012;
          let trackL = exp(-pow((uBore + 18.5) / 6.0, 2.0));
          let trackR = exp(-pow((uBore - 14.5) / 6.0, 2.0));
          c = max(c + vec3f(grain), vec3f(0.02)) * (1.0 - 0.25 * clamp(trackL + trackR, 0.0, 1.0));
          let joint = markPeriodic(d, 60.0, 0.32, aaRoad);
          c *= 1.0 - 0.22 * joint;
          let yEdge = markBand(uBore, -boreHalf + 4.0, -boreHalf + 5.2, aa);
          let wEdge = markBand(uBore, boreHalf - 9.2, boreHalf - 8.0, aa);
          let cDash = markBand(uBore, -2.55, -1.45, aa) * markPeriodic(d, 120.0, 36.0, aaRoad);
          let stud = markBand(uBore, -2.35, -1.65, aa) * markPeriodic(d + 42.0, 120.0, 1.4, aaRoad);
          c = mix(c, yellow, yEdge);
          c = mix(c, white, clamp(wEdge + cDash, 0.0, 1.0));
          c = mix(c, vec3f(0.95, 0.92, 0.80), stud * 0.75);
          res.albedo = c;
          res.rough = 0.78;
          done = true;
        }

        // 2b. Interior Raised Safety Curbs & Pedestrian Walkways: smooth analytical slope/side normals with zero step stripes.
        if (!done && d >= 10.0 && d <= 5828.3 && stuff == 7u && dy >= 0.4 && dy <= 6.4 && lw < boreHalf - 0.3) {
          let onInner = uBore <= -boreHalf + 3.5 && dy <= 4.4;
          let onOuter = uBore >= boreHalf - 7.5 && dy <= 6.4;
          if (onInner || onOuter) {
            let mSlope = bwFloorSlope(d);
            let wSide = select(-1.0, 1.0, w >= 0.0);
            let inDir = select(-1.0, 1.0, onInner);
            let nFace = vec3f(wSide * inDir * 0.1668122, 0.0, wSide * inDir * 0.9859887);
            if (nIn.y > 0.5) {
              res.n = normalize(vec3f(-mSlope * -0.9859887, 1.0, -mSlope * 0.1668122));
              res.smoothed = true;
              res.ao = 0.88;
            } else if (dot(nIn, nFace) > 0.05) {
              res.n = nFace;
              res.smoothed = true;
              res.ao = mix(0.74, 0.90, smoothstep(0.5, 4.5, dy));
            }
            let joint = markPeriodic(d, 60.0, 0.25, aa);
            res.albedo = albedoIn * (1.0 - 0.14 * joint);
            res.rough = 0.82;
            done = true;
          }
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

        // 3a. East Portal headhouse (bay.rs broadway_east_headhouse): weathered board-formed concrete, a deep lintel over
        // the mouth, a relief band, and a tall band of dark glazing between proud vertical fins. Every face is snapped to
        // the tunnel's own axes so the 9.6 degree skew to the cell grid never shows as pleats.
        // The bores' end faces just inside the mouth (d 14..15.5) face out of the portal: shade them flat with the headhouse,
        // not with the vault's normal, or their arch edge reads as a row of dark teeth under the lintel.
        let endFace = d > 13.5 && d < 15.6 && abs(dot(nIn, vec3f(0.9859887, 0.0, -0.1668122))) > 0.7;
        if (!done && d >= -5.0 && d <= 62.0 && abs(w) <= 112.6 && dy >= 0.4 && dy <= 184.6 && (stuff == 7u || stuff == 11u || stuff == 12u || (stuff == 9u && endFace))
            && !(abs(w) < 88.0 && dy < 50.6 && d > -4.4 && !endFace) && !(d > 13.5 && abs(w) < 98.5 && dy < 56.0 && !endFace)) {
          let faceN = vec3f(0.9859887, 0.0, -0.1668122);
          let sideN = vec3f(0.1668122, 0.0, 0.9859887);
          var n = nIn;
          if (abs(nIn.y) < 0.5) {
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
          if (stuff == 11u) {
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
          } else if (endFace) {
            c = vec3f(0.34, 0.33, 0.31);
            ao = 0.62;
          } else if (nIn.y < -0.5) {
            // Soffits: the mouth's ceiling under the lintel and the fins' undersides.
            c *= 0.55;
            ao = 0.70;
          } else if (aw <= 92.4 && dy > 50.4 && dy <= 63.0) {
            c *= 1.06;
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

        // 3c. The crown light strip (LAMP): its glow is albedo x glow, so its albedo here sets how bright the pipe reads.
        if (!done && stuff == 15u && d >= 14.0 && d <= 5824.3 && lw <= 3.0 && dy >= 45.0) {
          res.albedo = albedoIn * BW_STRIP_GAIN;
          done = true;
        }

        // 4. Inside the bores (d in 14..5824): the horseshoe lining (bay.rs broadway_vault_r2: vertical to the springline at
        // 2.0 m, then a half-ellipse to the crown at 5.2 m) with its analytical normal, so the 10 cm steps of the vault never
        // show, and glazed tile laid in rows along the arc: a grime band at the kerbs, the buff dado to car height under
        // a dark red pinstripe, and pale tile over the walls and vault that catches the crown strip as one long highlight.
        if (!done && d >= 14.0 && d <= 5824.3 && (stuff == 9u || stuff == 7u) && dy >= 3.2 && dy <= 52.6 && lw < boreHalf + 1.6) {
          let cd = floor((d + 450.0) / 900.0) * 900.0;
          let nearDoor = d >= 600.0 && d <= 5238.0 && uBore < 0.0 && abs(d - cd) <= 13.2 && dy <= 28.5;
          let spring = 20.0;
          let rise = 32.0;
          let rx = lw / boreHalf;
          let ry = max(dy - spring, 0.0) / rise;
          let r = sqrt(rx * rx + ry * ry);
          if (!nearDoor && r >= 0.9 && r <= 1.12) {
            let wSide = select(-1.0, 1.0, w >= 0.0);
            let inDir = select(-1.0, 1.0, uBore < 0.0);
            let gl = rx / boreHalf;
            let gy = ry / rise;
            let lat = wSide * inDir * gl;
            let nV = normalize(vec3f(lat * 0.1668122, -gy, lat * 0.9859887));
            if (dot(nIn, nV) > -0.2) {
              res.n = nV;
              res.smoothed = true;
              // Arc length up the lining from the floor (cells), so tile rows stay even over the vault.
              let phi = atan2(ry, max(rx, 1e-3));
              let s = select(dy, spring + phi * 0.5 * (boreHalf + rise), dy > spring);
              let tileRow = floor(s);
              let stagger = (tileRow - 2.0 * floor(tileRow * 0.5)) * 1.0;
              let tileCol = floor((d + stagger) * 0.5);
              let kiln = (wallHash(vec2f(tileCol, tileRow), 1952u) - 0.5) * 0.035;
              let fade = 1.0 - smoothstep(220.0, 750.0, t);
              let grout = clamp(markPeriodic(s, 1.0, 0.06, aa) + markPeriodic(d + stagger, 2.0, 0.05, aa) * 0.6, 0.0, 1.0) * fade;
              let ring = markPeriodic(d, 60.0, 0.22, aa);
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
              res.ao = mix(0.78, 1.0, smoothstep(4.0, 14.0, dy));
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
            let baseW = select(vec3f(0.41, 0.405, 0.392), albedoIn, dy <= 5.4 && abs(w) < 90.5);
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
      }
    }
  }
  return res;
}
`
