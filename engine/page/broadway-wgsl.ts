// Analytical sub-pixel surface shader for San Francisco's 583.8 m twin-bore Robert C. Levy Broadway Tunnel (#352).
// Guarded by a tight integer AABB check so it adds zero GPU cost anywhere else in the city.
// Uses exact integer-split world coordinates (matching marks.ts) for sub-millimetre precision at x ≈ 518,304:
// - Smooth analytical roadbed, curb, wall, arch, facade, wing-wall & retaining-wall normals + analytical tunnel AO
//   (eliminating voxel-step GTAO moire, sloped-floor lines, right-wall pleats, and arch speckles)
// - Sub-pixel anti-aliased interior & approach plaza lane markings (C1-tangent-matched to outer marks.bin)
// - Glossy running-bond 4"x8" cream glazed ceramic subway tiles with subtle kiln variation, grout, and dado trim
// - Crisp retroreflective 5x6 Highway Gothic "BROADWAY / TUNNEL" signage and sculpted patinated-bronze relief frieze

export const BROADWAY_WGSL = /* wgsl */ `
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
    if (atX >= 511900 && atX <= 518800 && atZ >= 664850 && atZ <= 666500) {
      let rx = f32(wxI - 518304) + lp.x;
      let rz = f32(wzI - 665182) + lp.z - 0.6;
      let d = rx * -0.9859887 + rz * 0.1668122;
      let w = rx * 0.1668122 + rz * 0.9859887;
      if (d >= -360.0 && d <= 6220.0 && abs(w) <= 125.0) {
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
        if (HAS_ROAD && (onEastPlaza || onWestPlaza) && stuff == 6u && dy >= -10.0 && dy <= 5.0) {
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
        if (HAS_ROAD && !done && d >= -1.0 && d <= 5839.3 && stuff == 7u && dy >= -0.4 && dy <= 1.8 && uBore > -boreHalf + 2.6 && uBore < boreHalf - 6.6) {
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
        if (HAS_ROAD && !done && d >= 10.0 && d <= 5828.3 && stuff == 7u && dy >= 0.4 && dy <= 6.4 && lw < boreHalf - 0.3) {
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

        // 3. Portal Facade Signage, Sculpted Bronze Relief Frieze, Curved Arch Barrel & Portal Masonry (East & West Portals).
        let onEastFace = d >= -2.6 && d <= 0.9;
        let onWestFace = d >= 5837.4 && d <= 5840.9;
        if (!done && (onEastFace || onWestFace)) {
          let faceN = select(vec3f(-0.9859887, 0.0, 0.1668122), vec3f(0.9859887, 0.0, -0.1668122), onEastFace);
          let facingOut = abs(nIn.y) < 0.5 && dot(nIn, faceN) > 0.05;
          let pH = select(87.0, 69.0, onEastFace);
          if (facingOut) {
            // Centered Caltrans highway green "BROADWAY / TUNNEL" sign with subtle retroreflective lettering at night.
            if (HAS_MASONRY && stuff == 12u && abs(w) <= 26.4 && dy >= 52.8 && dy <= 61.2) {
              res.n = faceN;
              res.smoothed = true;
              res.ao = 0.96;
              let signX = select(w, -w, onEastFace);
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
            } else if (HAS_ROAD && onEastFace && stuff == 7u && abs(w) >= 30.8 && abs(w) <= 90.2 && dy >= 54.8 && dy <= 61.2) {
              // East Portal sculpted patinated-bronze bas-relief dragon/cloud scrollwork frieze flanking the sign.
              res.n = faceN;
              res.smoothed = true;
              res.ao = 0.94;
              let fx = (abs(w) - 31.0) / 59.0;
              let fy2 = (dy - 55.0) / 6.0;
              let scroll1 = sin(fx * 56.55 + sin(fy2 * 9.42) * 1.15);
              let scroll2 = cos(fx * 28.27 - cos(fy2 * 6.2832) * 1.35);
              let filigree = sin(fx * 113.1 + fy2 * 12.56) * 0.25;
              let relief = smoothstep(-0.2, 0.65, scroll1 * 0.45 + scroll2 * 0.40 + filigree);
              let frame = markBand(fy2, 0.0, 0.14, aa * 0.25) + markBand(fy2, 0.86, 1.0, aa * 0.25)
                + markBand(fx, 0.0, 0.020, aa * 0.05) + markBand(fx, 0.980, 1.0, aa * 0.05);
              let patina = vec3f(0.13, 0.098, 0.058);
              let bronze = vec3f(0.40, 0.285, 0.135);
              let trim = vec3f(0.22, 0.165, 0.085);
              var c = mix(patina, bronze, relief * 0.85);
              c = mix(c, trim, clamp(frame, 0.0, 1.0));
              res.albedo = c;
              res.rough = 0.40;
              done = true;
            } else if (HAS_ROAD && stuff == 7u && abs(w) <= 108.0 && dy >= 0.0 && dy <= pH) {
              // Smooth analytical concrete portal masonry face (eliminating 60 cm vertical pleats & 10 cm paint squares).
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

        // 3b. Smooth Curved Arch Barrel inside East & West Portal Mouths (d_face in -2.2..14.5): eliminates arch stippling.
        let inEastArch = d >= -2.2 && d <= 14.5;
        let inWestArch = d >= 5823.8 && d <= 5840.5;
        if (HAS_ROAD && !done && (inEastArch || inWestArch) && stuff == 7u && dy >= 24.0 && dy <= 52.0) {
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

        // 4. Interior Tunnel Walls (d in 14..5824): smooth analytical wall normal + analytical AO + glossy 4"x8" cream ceramic tile.
        if (!done && d >= 14.0 && d <= 5824.3 && abs(nIn.y) < 0.5 && dy >= 3.2 && dy <= 47.6 && abs(lw - boreHalf) < 1.6) {
          let cd = floor((d + 450.0) / 900.0) * 900.0;
          let nearDoor = d >= 600.0 && d <= 5238.0 && uBore < 0.0 && abs(d - cd) <= 13.2 && dy <= 28.5;
          if (!nearDoor && ((HAS_MASONRY && stuff == 9u) || (HAS_ROAD && stuff == 7u))) {
            let wSide = select(-1.0, 1.0, w >= 0.0);
            let inDir = select(-1.0, 1.0, uBore < 0.0);
            let nWall = vec3f(wSide * inDir * 0.1668122, 0.0, wSide * inDir * 0.9859887);
            if (dot(nIn, nWall) > 0.05) {
              res.n = nWall;
              res.smoothed = true;
              let botAo = mix(0.76, 0.96, smoothstep(4.0, 12.0, dy));
              let topAo = mix(0.84, 1.0, smoothstep(45.5, 37.5, dy));
              res.ao = botAo * topAo;
            }
            if (HAS_MASONRY && dy <= 37.0 && stuff == 9u) {
              let tileRow = floor(dy);
              let stagger = (tileRow - 2.0 * floor(tileRow * 0.5)) * 1.0;
              let tileCol = floor((d + stagger) * 0.5);
              let kiln = (wallHash(vec2f(tileCol, tileRow), 1952u) - 0.5) * 0.042;
              let groutH = markPeriodic(dy, 1.0, 0.06, aa);
              let groutV = markPeriodic(d + stagger, 2.0, 0.06, aa);
              let grout = clamp(groutH + groutV, 0.0, 1.0) * (1.0 - smoothstep(220.0, 750.0, t));
              let seam6m = markPeriodic(d, 60.0, 0.28, aa);
              let splash = mix(0.86, 1.0, smoothstep(4.5, 14.0, dy));
              var c = (vec3f(0.68, 0.61, 0.48) + vec3f(kiln, kiln * 0.92, kiln * 0.78)) * splash;
              c = mix(c, vec3f(0.32, 0.29, 0.24), grout * 0.65);
              c = mix(c, vec3f(0.22, 0.21, 0.19), seam6m * 0.7);
              let baseBand = select(markBand(dy, 3.8, 5.1, aa), markBand(dy, 5.8, 7.0, aa), uBore > 0.0);
              let capBand = markBand(dy, 35.0, 37.0, aa);
              c = mix(c, vec3f(0.14, 0.14, 0.135), baseBand * 0.85);
              c = mix(c, vec3f(0.20, 0.22, 0.20), capBand * 0.9);
              res.albedo = c;
              res.rough = 0.28;
              done = true;
            } else if (HAS_ROAD && dy > 37.0 && stuff == 7u) {
              let panelV = markPeriodic(d, 60.0, 0.25, aa);
              let formH = markPeriodic(dy, 3.0, 0.08, aa) * (1.0 - smoothstep(200.0, 600.0, t));
              let micro = (noise2(vec2f(d * 0.4, dy * 0.6)) - 0.5) * 0.032;
              var c = max(albedoIn + vec3f(micro), vec3f(0.05));
              c *= 1.0 - 0.18 * panelV - 0.08 * formH;
              res.albedo = c;
              res.rough = 0.82;
              done = true;
            }
          }
        }

        // 5. Interior Flat Suspended Concrete Ceiling, Cornice Haunches & 6 m Transverse Beams (dy >= 43.2).
        if (HAS_ROAD && !done && d >= 14.0 && d <= 5824.3 && stuff == 7u && dy >= 43.2 && dy <= 49.5 && lw < boreHalf + 0.5) {
          if (nIn.y < -0.5) {
            res.n = vec3f(0.0, -1.0, 0.0);
            res.smoothed = true;
            res.ao = mix(0.82, 0.94, smoothstep(boreHalf - 1.0, boreHalf - 12.0, lw));
            let seam6m = markPeriodic(d, 60.0, 0.28, aa);
            let panelW = markPeriodic(uBore + 30.0, 15.0, 0.18, aa) * (1.0 - smoothstep(250.0, 750.0, t));
            let soot = exp(-pow(uBore / 14.0, 2.0)) * 0.15;
            let grain = (noise2(vec2f(d * 0.35, uBore * 0.35)) - 0.5) * 0.028;
            var c = max(albedoIn + vec3f(grain), vec3f(0.05)) * (1.0 - soot);
            c *= 1.0 - 0.16 * seam6m - 0.07 * panelW;
            res.albedo = c;
            res.rough = 0.86;
            done = true;
          } else if (abs(nIn.y) < 0.5) {
            // Smooth cornice inner vertical side & transverse beam front/back faces.
            let wSide = select(-1.0, 1.0, w >= 0.0);
            let inDir = select(-1.0, 1.0, uBore < 0.0);
            let nCorn = vec3f(wSide * inDir * 0.1668122, 0.0, wSide * inDir * 0.9859887);
            let nBeamA = vec3f(0.9859887, 0.0, -0.1668122);
            if (abs(lw - (boreHalf - 4.0)) < 1.5 && dot(nIn, nCorn) > 0.05) {
              res.n = nCorn;
              res.smoothed = true;
              res.ao = 0.85;
              res.rough = 0.84;
              done = true;
            } else if (dy >= 45.2 && abs(dot(nIn, nBeamA)) > 0.05) {
              res.n = select(-nBeamA, nBeamA, dot(nIn, nBeamA) > 0.0);
              res.smoothed = true;
              res.ao = 0.84;
              res.rough = 0.84;
              done = true;
            }
          }
        }

        // 6. Exterior East Portal Wing-Walls, West Portal Cut Retaining Walls & Central Medians (zero moire on both sides).
        if (HAS_ROAD && !done && (d < -2.0 || d > 5840.0)) {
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
          } else if (d > 5840.0 && d <= 6088.0 && stuff == 7u && abs(w) >= 78.2 && abs(w) <= 109.0 && dy >= 0.2 && dy <= 112.0) {
            // West Portal monumental 1952 poured-concrete cut retaining walls, pilasters & outer pedestrian walks.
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
            let joint = markPeriodic(d - 5838.302, 60.0, 0.28, aa);
            let micro = (noise2(vec2f(d * 0.22, dy * 0.22)) - 0.5) * 0.028 + (noise2(vec2f(d * 0.06, dy * 0.06)) - 0.5) * 0.032;
            let isYellowCurb = dy <= 5.4 && abs(w) < 81.2;
            let isCoping = dy >= 103.5;
            let baseC = select(select(vec3f(0.38, 0.375, 0.365), vec3f(0.49, 0.485, 0.472), isCoping), albedoIn, isYellowCurb);
            res.albedo = max(baseC + vec3f(micro), vec3f(0.08)) * (1.0 - 0.10 * formH - 0.16 * joint);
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
