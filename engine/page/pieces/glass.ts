// The pieces pass WGSL, split from pieces.ts (#1603). `pieceCode` joins the chunks back into one module.
/** Glass: panes, cracks, tint and glint passes, and the probe glass entry point. */
export function pieceGlassWgsl(probe: boolean, indirect: boolean): string {
  return /* wgsl */ `fn folded(in: Out, front: bool) -> bool { return in.hasSmooth != 0u && front != (dot(in.lit, in.seen) < 0.0); }
// On smooth exterior glass seen from outside, test the smooth normal facing the camera (instead of raw voxel-stair
// face winding), so curved windshield ±Z risers and sloped rear-window +Y treads stay 100% watertight with
// zero vertical/horizontal sky holes while fs_near + less-equal guarantees every pixel tints exactly once (#262).
fn glassCulled(in: Out, front: bool) -> bool {
  if (in.hasSmooth == 0u) { return false; }
  if (!eyeInsidePiece()) { return in.inner != 0u || dot(in.lit, in.seen) >= 0.0; }
  return folded(in, front);
}
fn pane(in: Out) -> bool {
  if ((in.kind & 15u) != 11u) { return false; }
  let towards = dot(in.facing, in.seen) < 0.0;
  if (u.cell >= 1.0) { return towards; }
  if (eyeInsidePiece()) { return (u.smoothOn == 0.0 || in.inner != 0u) && towards; }
  // On a smooth fine piece seen from outside, only smooth outer skin faces are panes (never raw inner stair back-faces).
  if (u.smoothOn > 0.0) { return in.hasSmooth != 0u; }
  return (u.smoothOn == 0.0 || in.inner == 0u) && towards && dot(in.n, in.at - vec3f(u.midX, u.midY, u.midZ)) > 0.0;
}
// Only the pane nearest the eye is drawn at a pixel (#255): its depth is laid first, and the tint and the glint are
// drawn only where a face is at it. A curved pane of finer cells is a stair that is jagged across it too, and the
// faces of every step, and of the far windows seen through the near one, each tinted the picture and each added its
// mirror again: white dashes and the cabin's far glass glowing through a car's rear window. Only from outside the
// piece: a pane's depth in front of the world tells the TAA (march patchVelocity) a moving thing is there, which keeps
// no history, and from the seat the whole street through the windscreen shimmered.
@fragment fn fs_near(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  if (!pane(in) || glassCulled(in, front) || eyeInsidePiece()) { discard; }
  return vec4f(0.0);
}
@fragment fn fs_near_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  if (!pane(in) || glassCulled(in, front) || eyeInsidePiece()) { discard; }
  return PieceVelOut(vec4f(0.0), pieceVel(in));
}
// How much a pane mirrors. In cells finer than the world's a sloping pane is a stair of small faces, half of them seen
// nearly along: each mirrored the sky hard and a windscreen was bands of blue. There the look along a face counts for
// no more than a look at 53 degrees, so every step of the stair mirrors alike.
// A smooth pane (#38) has no stair: it mirrors as glass does, but for at most a little over half at a glance (its
// corners still turn cell by cell, and every turn of a mirror at a glance was a bright fleck).
fn paneMirror(rd: vec3f, n: vec3f, soft: bool) -> f32 {
  if (soft) { return min(glassMirror(rd, n), 0.72 * looks.material[11].mirror); }
  if (u.cell >= 1.0) { return glassMirror(rd, n); }
  let facing = min(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 0.4);
  return looks.material[11].mirror * (0.08 + 0.92 * pow(facing, 5.0));
}
// Glass broken into pieces (#37, #62): Voronoi cell edges near the impact bullseye, with
// distance-adaptive anti-aliasing (px) and a per-shard facet seed for crystalline sky glints.
fn crackNet(p: vec2f, px: f32) -> vec2f {
  let q = p / 2.2;
  let c = floor(q);
  let f = fract(q);
  var d1 = 8.0;
  var d2 = 8.0;
  var cellId = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let o = vec2f(f32(i), f32(j));
      let h = vec2f(deformHash(vec3f(c + o, 3.0)), deformHash(vec3f(c + o, 9.0)));
      let d = length(o + h - f);
      if (d < d1) { d2 = d1; d1 = d; cellId = h.x - 0.5; } else if (d < d2) { d2 = d; }
    }
  }
  let w = 0.035;
  let edge = (1.0 - smoothstep(w, w + max(0.055, px * 0.55), d2 - d1)) * (0.09 / (0.09 + px * 0.45));
  return vec2f(edge, cellId);
}
// Shattered laminated auto-glass (#37, #61, #62): evaluates each struck window (front, rear, left,
// right) from its own per-window origin u.cracks[w], returning (crackIntensity, facetTilt).
// Compact crushed impact bullseye + piecewise-straight jagged radial rays + straight-chord cobweb
// arcs + tight shatter mosaic near the core, clipped to each window plane and distance anti-aliased.
// The camera and window share the same local coordinate frame.
fn eyeInsidePiece() -> bool {
  let eye = u.com + transpose(mat3x3f(u.c0,u.c1,u.c2)) * (u.eye-u.pos) / u.cell;
  let mid = vec3f(u.midX,u.midY,u.midZ);
  return all(abs(eye-mid) < mid);
}
fn paneCrack(in: Out) -> vec2f {
  if (u.crashInfo.w <= 0.01) { return vec2f(0.0); }
  let viewDist = length(in.seen);
  let px = max(viewDist * u.tanHalf * 0.022, 0.018);
  var bestTotal = 0.0;
  var bestTilt = 0.0;
  for (var w = 0u; w < 4u; w++) {
    let cr = u.cracks[w];
    let crack = cr.w;
    if (crack <= 0.01) { continue; }
    let origin = cr.xyz;
    // In cells of 2.5 cm, whatever the piece's own: a web is as fine on a cabin of 1.25 cm cells.
    let p = (in.at - origin) * u.cell * 4.0;
    let maxReach = 19.2 + 30.4 * crack;
    if (length(p) >= maxReach) { continue; }
    // Unwrap around the cabin. A side blow can crack the edge of the windshield:
    // projecting that pane along the impact direction collapsed the web into horizontal lines.
    let mid = max(vec2f(u.midX, u.midZ), vec2f(1.0));
    let radial = (origin.xz - mid) / mid;
    let here = (in.at.xz - mid) / mid;
    let arc = atan2(radial.x * here.y - radial.y * here.x, dot(radial, here));
    let span = max(1.0, length(radial.yx * mid));
    let across = vec2f(arc * span * u.cell * 4.0, p.y * 1.22);
    let dist = length(across);
    if (dist >= maxReach) { continue; }
    let angle = atan2(across.y, across.x);
    let rayCount = 11.0;
    let sectorSpan = 6.2831853 / rayCount;
    let uAngle = angle + 3.14159265;
    let sector = floor(uAngle / sectorSpan);
    let rayReach = maxReach * (0.58 + 0.42 * deformHash(vec3f(sector, 2.0 + f32(w), 5.0)));
    let amount = clamp(crack * 1.40, 0.30, 1.0) * (1.0 - smoothstep(rayReach * 0.38, rayReach, dist));
    if (amount <= 0.005) { continue; }
    // 1. Compact crushed laminated impact bullseye core (bolder outside, smaller inside cabin -> no lens-flare starburst).
    let bullNoise = (deformHash(vec3f(sector, 9.0, 3.0 + f32(w))) - 0.5) * 0.9;
    let insideEye = eyeInsidePiece();
    let bullRadius = (select(1.85, 1.3, insideEye) + select(2.35, 1.8, insideEye) * crack) * select(0.75, 1.0, in.hasSmooth != 0u);
    let bullseye = (1.0 - smoothstep(bullRadius * 0.40, bullRadius + px * 1.2, dist + bullNoise)) * clamp(crack * select(1.65, 1.45, insideEye), 0.42, 0.95);
    // 2. Piecewise-straight jagged radial fracture rays tapering finely so nearby cars stay legible.
    let seg = floor(dist / 4.2);
    let segF = fract(dist / 4.2);
    let k0 = (deformHash(vec3f(sector, seg, 7.0 + f32(w))) - 0.5) * 0.19;
    let k1 = (deformHash(vec3f(sector, seg + 1.0, 7.0 + f32(w))) - 0.5) * 0.19;
    let jag = mix(k0, k1, segF);
    let localA = fract(uAngle / sectorSpan + jag) - 0.5;
    let rayDist = abs(localA) * max(dist, 1.5) * sectorSpan;
    let fineScale = select(0.78, 1.0, in.hasSmooth != 0u);
    let extBold = select(1.18, 0.72, insideEye);
    let rayWidth = mix(0.11 * extBold, 0.022 * extBold, clamp(dist / rayReach, 0.0, 1.0)) * fineScale;
    let rayVis = max(rayWidth / (rayWidth + px * 0.24), select(0.52, 0.30, insideEye));
    let rays = (1.0 - smoothstep(rayWidth, rayWidth + px * 0.85, rayDist)) * rayVis * clamp(amount * 1.35, 0.0, 0.94);
    // 3. Straight-chord staggered cobweb cross-cracks between adjacent radial rays.
    let chordDist = dist * cos(localA * sectorSpan);
    let ringOffset = deformHash(vec3f(sector, 6.0, 1.0 + f32(w))) * 2.8;
    let ringSpace = 3.5 + 0.14 * dist;
    let ringDist = abs(fract((chordDist + ringOffset) / ringSpace) - 0.5) * ringSpace;
    let ringWidth = 0.045 * extBold * fineScale;
    let ringEnv = smoothstep(bullRadius * 0.7, bullRadius * 1.5, dist) * (1.0 - smoothstep(rayReach * 0.35, rayReach * 0.84, dist));
    let ringVis = max(ringWidth / (ringWidth + px * 0.32), select(0.38, 0.28, insideEye));
    let rings = (1.0 - smoothstep(ringWidth, ringWidth + px * 0.88, ringDist)) * ringVis * ringEnv * clamp(amount * 1.20, 0.0, 0.84);
    // 4. Fine Voronoi shatter mosaic + milky laminated PVB crush haze concentrated tightly near the impact core.
    let netMask = 1.0 - smoothstep(bullRadius * 1.1, bullRadius * 3.8, dist);
    var net = vec2f(0.0);
    if (netMask > 0.01) { net = crackNet(across * 1.25, px); }
    let mosaic = net.x * netMask * clamp(crack * 1.38, 0.0, 0.88);
    let milkyHaze = (1.0 - smoothstep(bullRadius * 0.20, bullRadius * 2.35, dist + bullNoise * 0.6)) * select(0.46, 0.16, insideEye) * clamp(crack * 1.25, 0.0, 1.0);
    var total = max(max(bullseye, rays), max(rings, mosaic));
    total = max(total, bullseye * 0.72 + milkyHaze + netMask * crack * 0.14);
    if (total > bestTotal) {
      bestTotal = total;
      bestTilt = net.y * netMask * clamp(crack * 1.2, 0.0, 1.0);
    }
  }
  // Seen from inside, keep the narrow forward road corridor clear of glare.
  if (bestTotal > 0.0 && eyeInsidePiece()) {
    let rd = normalize(in.seen);
    let centerCone = smoothstep(0.955, 0.992, dot(rd, u.forward));
    bestTotal *= mix(1.0, 0.28, centerCone);
  }
  return vec2f(clamp(bestTotal, 0.0, 1.0), bestTilt);
}
// A vehicle's glass (one with lamps, street.ts and living.ts: lampAxis is its front, lit or not) is tinted, grey with
// a little green (#255). Through a rear window from the chase camera a cabin is dark, as a photograph shows it: a grey
// kind of glass was no tint at all, and the seats showed through it nearly as bright as in the open. From the seat the
// eye looks through the windscreen, which lets most light through, as a real one must. A lantern's glass, a gem, a
// house front's panes stay as they were.
fn carGlass() -> vec3f {
  if (u.lampAxis == 0.0 || u.cell >= 1.0) { return vec3f(1.0); }
  // Smoked factory automotive privacy glass seen from outside: deep glossy tint showing subtle interior silhouette
  // without harsh bright-sky cutouts, while keeping first-person driver visibility crystal-clear from the seat (#255, #262).
  return select(vec3f(0.042, 0.052, 0.056), vec3f(0.82, 0.86, 0.85), eyeInsidePiece());
}
fn evalTint(in: Out, front: bool) -> vec4f {
  let band = select(paneBand(in, dpdx(in.tex), dpdy(in.tex)), 0.0, eyeInsidePiece());
  if (!pane(in)) { discard; }
  // A smooth pane is one skin, and tints once: where a step of its stair is drawn shut, the sliver left of its riser
  // looks the other way from the skin round it and lies over it, and tinted too it was a dot at every step of a
  // window. Also discard raw unsmoothed inner-wall voxel faces of glass when viewed from outside the car so curved
  // side windows never draw vertical stair-step stripes behind the front windshield.
  if (in.inner != 0u && !eyeInsidePiece()) { discard; }
  if (glassCulled(in, front)) { discard; }
  let dbg = (u32(u.ghost) >> 1u) & 7u;
  if (dbg != 0u) {
    return vec4f(0.14, 0.14, 0.16, 1.0);
  }
  let rd = normalize(in.seen);
  // (A picture already toned: what lets a share through of the light lets about that share's root through of the picture.)
  let soft = smoothSeen(in, rd);
  let n = select(in.facing, litBy(in, rd), soft);
  // A crack scatters light and lets less through; interior cabin glass keeps dark fracture contrast while staying drivable.
  let cracked = paneCrack(in).x;
  let block = select(0.74, 0.48, cracked > 0.0 && eyeInsidePiece());
  let through = 1.0 - block * cracked;
  // (From the seat of a finer thing its glass is seen by the stair of its inner faces, each mirroring by its own
  // square normal: bars across the windscreen. Seen from within it lets the light through evenly and mirrors nothing.)
  let within = u.cell < 1.0 && eyeInsidePiece();
  let mirrored = select(0.0, paneMirror(rd, n, soft), u.mirrors > 0.5 && !within);
  // Tinted glass (a pane painted a grey, on a thing of finer cells) is dark from outside, as a car's is by day: the
  // cabin behind it is dim. From the seat it is seen through as clear glass is; glass of its own colour (0) is clear
  // both ways, and a loose piece of the world's glass is as it was.
  let ci = (in.kind >> 8u) & 255u;
  var dim = 1.0;
  if (ci != 0u && u.cell < 1.0 && !eyeInsidePiece()) {
    let c = looks.palette[ci].rgb;
    dim = mix(0.05, 1.0, pow(clamp(pow(max(max(c.r, c.g), c.b), 1.0 / 2.2) / 0.86, 0.0, 1.0), 1.5));
  }
  var tintCol = glassTint(in.kind, u.cell + 0.5) * min(vec3f(dim), carGlass()) * 0.94 * (1.0 - mirrored) * through * (1.0 - band);
  if (wbKnobs.fx1.y > 0.5) {
    tintCol = clamp(tintCol * wbKnobs.glass0.x * wbKnobs.glass0.w, vec3f(0.0), vec3f(1.0));
    if (wbKnobs.glass0.y >= 0.0) {
      let transMag = 1.0 - clamp(wbKnobs.glass0.y, 0.0, 1.0);
      tintCol = glassTint(in.kind, u.cell + 0.5) * (transMag * through * (1.0 - band));
    }
  }
  return vec4f(tintCol, 1.0);
}
@fragment fn fs_tint(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return evalTint(in, front);
}
@fragment fn fs_tint_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return PieceVelOut(evalTint(in, front), vec2f(0.0));
}
fn evalGlint(in: Out, front: bool) -> vec4f {
  if (!pane(in)) { discard; }
  // (A smooth pane seen from behind lets the light through, and mirrors nothing to this side; nor does a sliver of
  // it that looks the other way from its skin, nor raw unsmoothed inner glass treads seen through the windshield.)
  if (in.inner != 0u && !eyeInsidePiece()) { discard; }
  if (glassCulled(in, front)) { discard; }
  let rd = normalize(in.seen);
  let m = looks.material[11];
  let soft = smoothSeen(in, rd);
  var n = select(in.facing, litBy(in, rd), soft);
  let crackInfo = paneCrack(in);
  let cracked = crackInfo.x;
  let tilt = crackInfo.y;
  let dbg = (u32(u.ghost) >> 1u) & 7u;
  if (dbg != 0u) {
    let dbgShade = 0.55 + 0.45 * max(dot(n, u.sun), 0.0);
    if (dbg == 1u) { return vec4f(vec3f(0.05, 0.92, 0.78) * dbgShade, 0.0); }
    if (dbg == 2u) { return vec4f(materialFalseColour(in.kind & 15u) * dbgShade, 0.0); }
    if (dbg == 3u) {
      let hasPic = u.detail >= 64.0 && in.hasSmooth != 0u;
      return vec4f(select(vec3f(0.22, 0.24, 0.28), atlasViewColour(in.own), hasPic) * 0.85 * dbgShade, 0.0);
    }
    if (dbg == 4u) { return vec4f(n * 0.5 + 0.5, 0.0); }
    return vec4f(mix(vec3f(0.06, 0.08, 0.10), vec3f(0.15, 0.92, 0.96), clamp(cracked, 0.0, 1.0)), 0.0);
  }
  // Slightly tilt reflected sky on shattered exterior glass facets for crystalline broken-glass sparkle.
  if (in.hasSmooth != 0u && abs(tilt) > 0.01) {
    let side = normalize(cross(n, select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.9)));
    n = normalize(n + side * (tilt * 0.22));
  }
  // What it mirrors: the sky as the hour colours it, lighter towards the horizon (a body's glass does not ask the
  // world); a smooth pane, the street below the horizon too, with a softer horizon edge so grazing curved windshields
  // don't strobe across adjacent voxel steps (#155).
  let back = reflect(rd, n);
  let envDim = min(tubeLights.header.w, 1.0);
  let zebraMode = smoothstep(1.2, 1.8, tubeLights.header.w);
  let envKeep = 1.0 - envDim * 0.94;
  let envGain = select(1.0, wbKnobs.lamps0.w, wbKnobs.fx1.y > 0.5);
  let gReflGain = select(1.0, wbKnobs.glass0.z, wbKnobs.fx1.y > 0.5);
  let sky = select(mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(clamp(back.y, 0.0, 1.0), g.skyZenith.a)) * envKeep, streetEnv(back, in.open, 0.045) * envKeep, soft) * envGain;
  var direct = max(dot(n, u.sun), 0.0);
  if (direct > 0.0) { let sunny = sunlit(in.seen + u.eye, in.facing, 0u); if (sunny >= 0.0) { direct *= sunny; } }
  if (wbKnobs.fx1.y > 0.5) { direct *= wbKnobs.lighting0.y; }
  // Its own faint film, and the sun's glint off it.
  let own = shade(m.colour, n, rd, u.sun, direct * envKeep, in.open, m.rough, 0.0) * envKeep;
  // Crisp laminated frosted glass fracture glints on exterior impacts, staying strictly below bloom inside cabin.
  let crackFres = 0.45 + 0.55 * pow(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 1.6);
  let crackStrength = select(0.92 * crackFres, 0.28, cracked > 0.0 && eyeInsidePiece());
  let litCrack = shade(vec3f(0.62, 0.72, 0.82), n, rd, u.sun, max(direct, 0.42), max(in.open, 0.82), 0.20, 0.0);
  let transmitted = vec3f(0.70, 0.80, 0.90) * max(g.lightSun.a, 0.48);
  let crackLight = select(min(max(litCrack, transmitted), vec3f(0.64)), min(max(litCrack, transmitted), vec3f(1.18)), in.hasSmooth != 0u);
  // (From the seat it mirrors nothing: see fs_tint.)
  let mir = clamp(paneMirror(rd, n, soft) * gReflGain, 0.0, 1.0);
  let glassStudioMir = clamp(mix(mir, mix(0.28, 0.94, pow(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 3.0)) * gReflGain, smoothstep(0.2, 0.8, envDim)), 0.0, 1.0);
  var tubeGlass = evalTubeGlass(in.seen + u.eye, n, rd, glassStudioMir);
  if (zebraMode > 0.01) {
    tubeGlass = mix(tubeGlass, evalZebraDome(back, 0.05) * 0.85, zebraMode);
  }
  let add = (own * 0.1 + sky * mir + tubeGlass) * select(1.0, 0.0, u.cell < 1.0 && eyeInsidePiece()) + crackLight * cracked * crackStrength;
  return vec4f(max(add, vec3f(0.0)), 0.0);
}
@fragment fn fs_glint(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return evalGlint(in, front);
}
@fragment fn fs_glint_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return PieceVelOut(evalGlint(in, front), vec2f(0.0));
}
${probe ? `fn evalProbeGlass(in: Out, front: bool) -> vec4f {
  let tint = evalTint(in, front).rgb;
  let glint = evalGlint(in, front).rgb;
  let pSlot = findProbeSlot(in.pos.xy);
  if (pSlot >= 0) {
    let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
    if (abs(in.pos.z - zBuf) <= max(1e-6, zBuf * 2e-3)) {
      let ps = u32(pSlot);
      let m = looks.material[11];
      let prevHdr = probeOut[ps].hdrVoid.xyz;
      let opacity = clamp(1.0 - max(tint.r, max(tint.g, tint.b)), 0.0, 1.0);
      probeOut[ps].albedoRough = vec4f(m.colour, m.rough);
      probeOut[ps].diffuseSource = vec4f(probeOut[ps].diffuseSource.xyz * tint, 4.0);
      probeOut[ps].clearcoat = vec4f(glint, m.mirror);
      probeOut[ps].envContact = vec4f(glint, probeOut[ps].envContact.w);
      probeOut[ps].transOpacity = vec4f(tint, opacity);
      probeOut[ps].hdrVoid = vec4f(prevHdr * tint + glint, 0.0);
      probeOut[ps].info = vec4f(1.0, f32(in.kind), in.pos.z, 0.0);
    }
  }
  return vec4f(0.0);
}
@fragment fn fs_probe_glass(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return evalProbeGlass(in, front);
}
` : ''}`
}
