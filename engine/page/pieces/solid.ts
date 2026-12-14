// The pieces pass WGSL, split from pieces.ts (#1603). `pieceCode` joins the chunks back into one module.
import { HERO_NIGHT_LIFT, STYLE_C } from '../style.ts'

/** The opaque surface: `evalSolid` and its fragment entry points. */
export function pieceSolidWgsl(probe: boolean, indirect: boolean): string {
  return /* wgsl */ `fn evalSolid(in: Out) -> vec4f {
  let texDx = dpdx(in.tex);
  let texDy = dpdy(in.tex);
  let stuff = in.kind & 15u;
  let m = looks.material[stuff];
  // The cell as it was in the world when the body came loose, and the face as it then looked.
  // Paint goes by the world's cells: a finer thing's boards and bricks are the size the town's are.
  let inside = (in.at - in.n * 0.5) * u.cell;
  let rd = normalize(in.seen);
  let polished = (in.kind & 128u) != 0u;
  let soft = smoothSeen(in, rd);
  var albedo: vec3f;
  if (polished && soft) { albedo = factoryPaint(in.kind, in.at - in.n * 0.5); }
  else { albedo = paint(in.kind, vec3i(floor(inside)) + u.cells, in.n, 1.0, fract(inside), 1.0 / (max(length(in.seen), 1.0) * u.tanHalf * 0.0022)); }
  // Paint is on a car's outside. A face of a painted cell (or any upper-greenhouse pillar/trim cell above the engine
  // bay) with no smooth words looks into the cabin: the inside of its skin, which is its dark matte lining (#262).
  // On cleaved/cropped chunks (detailSpan.x > 0.5), outward-facing exterior hood/fender faces whose smooth corner word
  // was stripped by filterCarvedSurface keep their body paint, while sheared cut cross-section edges read as raw bare
  // galvanized sheet steel instead of harsh 1-voxel black outline borders!
  let fullX = in.at.x + u.texOffChar.x;
  let cleavedExteriorPaint = u.detailSpan.x > 0.5 && polished && (
    in.n.y > 0.5 ||
    (fullX > u.detailSpan.x * 0.58 && abs(in.n.z) > 0.5) ||
    (fullX > u.detailSpan.x * 0.86 && in.n.x > 0.5)
  );
  let inGreenhouse = u.detail >= 64.0 && in.at.y > u.midY * 1.05 && (u.detailSpan.x < 0.5 || fullX < u.detailSpan.x * 0.72);
  let cleavedCutSteel = u.detailSpan.x > 0.5 && in.inner != 0u && polished && !cleavedExteriorPaint && !inGreenhouse && fullX > u.detailSpan.x * 0.44;
  let lining = in.inner != 0u && !cleavedExteriorPaint && !cleavedCutSteel && (polished || (inGreenhouse && stuff != 15u));
  if (lining) { albedo = vec3f(0.010, 0.011, 0.013); }
  else if (cleavedCutSteel) { albedo = vec3f(0.30, 0.32, 0.35); }
  // Its detail over its cells' own colour, and how far the picture has a lamp here.
  // Far coarse pieces draw their glass faces opaque inside the solid pass (#957), shaded via the glazed path below.
  var lens = 0.0;
  var glazed = select(0.0, 1.0, stuff == 11u);
  var detailCover = 0.0;
  var procBadgeHit = 0.0;
  var procBadgeRough = 0.20;
  let pictured = u.detail >= 64.0 && in.hasSmooth != 0u && !lining && stuff != 14u;
  if (pictured) {
    let dt = detailAt(in.tex, in.own, texDx, texDy);
    albedo = mix(albedo, dt.colour.rgb, dt.colour.a);
    detailCover = dt.colour.a;
    lens = smoothstep(0.25, 0.6, dt.lamp) * dt.colour.a;
    glazed = smoothstep(0.25, 0.6, dt.pane) * dt.colour.a;
    let pb = evalRichterRoundel(in.tex, in.own, texDx, texDy);
    if (pb.hit > 0.001) {
      albedo = mix(albedo, pb.albedo, pb.hit);
      detailCover = max(detailCover, pb.hit);
      procBadgeHit = pb.hit;
      procBadgeRough = pb.rough;
    }
  }
  let lamp = stuff == 15u || lens > 0.5;
  let n = select(in.facing, litBy(in, rd), soft);
  let nSpread = max(length(dpdx(n)), length(dpdy(n)));
  var rough = m.rough;
  // Non-paint detail-atlas trim (black rubber A-pillar seals, frit borders, matte grilles, mirror stalks, lamp rims)
  // over a glossy steel paint cell is matte trim, not low-roughness metal: raising roughness prevents grazing
  // Fresnel white halos and GGX spikes from crusting black trim edges.
  // Bright neutral detail (chrome strips, grille surrounds, badges) is satin metal, not matte; and a lamp's lens is
  // clear polycarbonate, glossy (#262: made matte here, the headlamps were chalky plastic).
  let detailLum = dot(albedo, vec3f(0.3, 0.6, 0.1));
  let chrome = smoothstep(0.22, 0.45, detailLum) * (1.0 - smoothstep(0.12, 0.3, (max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b))) / max(max(albedo.r, max(albedo.g, albedo.b)), 0.001)));
  if (pictured && polished) {
    rough = mix(rough, mix(0.78, 0.42, chrome), detailCover * (1.0 - glazed) * (1.0 - lens));
    rough = mix(rough, 0.18, lens);
    rough = mix(rough, procBadgeRough, procBadgeHit);
  }
  // Geometric specular anti-aliasing: broaden microfacet roughness across high-curvature smooth edges so GGX
  // specular stays silky on curved A-pillars, mirror housings, lens borders, and fender ridges instead of sparkling white.
  if (soft) { rough = min(1.0, sqrt(rough * rough + min(nSpread * nSpread * 1.4, 0.36))); }
  // From the driver's seat looking at grazing angles across the car's own hood, tame extreme Fresnel sky glare
  // so dark hoods read as calm painted metal rather than a blinding silver foil strip along the windshield base,
  // and keep cabin lining strictly matte.
  let fromSeat = u.cell < 1.0 && eyeInsidePiece();
  // Interior-facing backsides of a car's outer shell (A/B/C-pillar inner walls, roof headliner, cowl back) seen
  // either from the driver's seat or through the windshields are dark matte cabin trim, never exterior car paint (#262).
  // Strictly exclude protruding exterior wing mirrors (abs(z - midZ) >= midZ * 0.78) and exterior roof rails (y >= midY * 1.78)
  // so downward/inward faces on mirror undersides and roof rails never turn into black checkerboard patches!
  let onWingMirror = abs(in.at.z - u.midZ) > u.midZ * 0.78 && in.at.y < u.midY * 1.38 && in.at.x > u.midX * 1.00 && in.at.x < u.midX * 1.36;
  let insideCabinBounds = !onWingMirror && abs(in.at.z - u.midZ) < u.midZ * 0.88 && in.at.y < u.midY * 1.84;
  let fromCenter = normalize(in.at - vec3f(u.midX, u.midY, u.midZ) + vec3f(1e-4));
  // Outside the car (!fromSeat), never overwrite smooth exterior B/C-pillar, mirror-stalk, or door-handle faces
  // (in.inner == 0u) with pitch-black cabin headliner — only genuinely inward interior back-faces qualify!
  let smoothInward = in.hasSmooth != 0u && dot(normalize(in.own), fromCenter) < select(-0.38, 0.14, fromSeat);
  let greenhouseBack = in.at.y > u.midY * 1.08 && in.at.x > u.midX * 0.24 && in.at.x < u.midX * 1.50 && dot(in.n, fromCenter) < select(-0.42, -0.12, fromSeat);
  let inGreenhouseInner = in.inner != 0u && in.at.y > u.midY * 1.08 && in.at.x < u.midX * 1.50;
  let inCabinShell = !cleavedCutSteel && u.detail >= 64.0 && insideCabinBounds && in.at.y > u.midY * 0.88 && in.at.x > u.midX * 0.22 && in.at.x < u.midX * 1.54 && (
    (fromSeat && in.n.y < -0.5) ||
    (fromSeat && abs(in.n.z) > 0.5 && in.n.z * (in.at.z - u.midZ) < 0.0) ||
    smoothInward ||
    greenhouseBack ||
    inGreenhouseInner ||
    (fromSeat && (in.inner != 0u || in.hasSmooth == 0u || in.n.x < -0.5))
  );
  if (inCabinShell || lining) {
    albedo = vec3f(0.020, 0.022, 0.026);
    rough = 0.92;
    glazed = 0.0;
    lens = 0.0;
  } else if (cleavedCutSteel) {
    rough = 0.36;
  } else if (fromSeat && stuff == 14u) { rough = max(rough, 0.88); }
  else if (fromSeat && polished && !lining) { rough = max(rough, 0.56); }
  // On smooth car paint, lift shallow stair-step openness (0.78..1.0 along gentle hood/roof slopes) toward 1.0 so
  // individual 2.5 cm treads do not cast dark horizontal AO stripes, while keeping deep wheel wells & grilles shaded.
  var open = select(in.open, mix(0.38, 1.0, smoothstep(0.0, 0.78, (in.open - 0.38) / 0.62)), soft && polished && !inCabinShell && !lining);
  if (wbKnobs.fx1.y > 0.5) {
    open = clamp(mix(1.0, open, wbKnobs.paint1.w), 0.0, 1.0);
    rough = clamp(rough * wbKnobs.paint0.x + wbKnobs.paint0.y, 0.02, 1.0);
  }
  var coat = select(1.0, 0.0, inCabinShell || lining || cleavedCutSteel);
  // Subtle analytical 1-pixel anti-aliased stamped automotive panel shutlines (hood-to-fender + door seams) so exterior
  // body panels read as real stamped coachwork instead of a monolithic clay shell.
  let shutFullS = select(vec3f(u.midX, u.midY, u.midZ) * 2.0, u.detailSpan.xyz, u.detailSpan.x > 0.5);
  let sx = (in.at.x + u.texOffChar.x) / max(shutFullS.x, 1.0);
  let sy = (in.at.y + u.texOffChar.y) / max(shutFullS.y, 1.0);
  let sz = abs((in.at.z + u.texOffChar.z) - shutFullS.z * 0.5) / max(shutFullS.z * 0.5, 1.0);
  let fwX = max(fwidth(sx), 0.0014);
  let fwZ = max(fwidth(sz), 0.0022);
  if (u.detail >= 64.0 && polished && soft && !inCabinShell && !lining && !cleavedCutSteel && !fromSeat && detailCover < 0.18 && in.wear.x < 0.05) {
    let hoodBand = smoothstep(0.67, 0.70, sx) * (1.0 - smoothstep(0.93, 0.96, sx)) * smoothstep(0.45, 0.52, sy) * smoothstep(0.35, 0.65, in.own.y);
    let hoodSeam = (1.0 - smoothstep(0.0024, 0.0024 + fwZ * 1.15, abs(sz - 0.77))) * hoodBand;
    let sideFace = smoothstep(0.58, 0.82, abs(in.own.z));
    let doorY = smoothstep(0.15, 0.19, sy) * (1.0 - smoothstep(0.56, 0.60, sy));
    let frontDoorLine = (1.0 - smoothstep(0.0015, 0.0015 + fwX * 1.15, abs(sx - 0.655))) * doorY * sideFace;
    let midDoorLine = (1.0 - smoothstep(0.0015, 0.0015 + fwX * 1.15, abs(sx - 0.425))) * doorY * sideFace;
    let rearDoorX = 0.245 + 0.035 * smoothstep(0.24, 0.52, sy);
    let rearDoorLine = (1.0 - smoothstep(0.0015, 0.0015 + fwX * 1.15, abs(sx - rearDoorX))) * smoothstep(0.24, 0.28, sy) * (1.0 - smoothstep(0.56, 0.60, sy)) * sideFace;
    let shutline = max(max(hoodSeam, frontDoorLine), max(midDoorLine, rearDoorLine)) * (1.0 - smoothstep(24.0, 58.0, length(in.seen)));
    if (shutline > 0.005) {
      let shutGain = select(1.0, wbKnobs.paint1.z, wbKnobs.fx1.y > 0.5);
      let sEff = clamp(shutline * shutGain, 0.0, 1.0);
      albedo = mix(albedo, albedo * 0.14 + vec3f(0.004, 0.004, 0.005), clamp(sEff * 0.82, 0.0, 1.0));
      rough = mix(rough, 0.82, clamp(sEff * 0.75, 0.0, 1.0));
      coat *= 1.0 - clamp(sEff * 0.85, 0.0, 1.0);
    }
  }
  var brokenLamp = 0.0;
  let hasLampAxis = u.lampAxis != 0.0;
  var lf = LampFrame(0.0, 0.0, 0.0, false);
  var cornerMask = 1.0;
  if (hasLampAxis) {
    lf = vehicleLampFrame(in);
    cornerMask = cornerMaskOf(lf);
  }
  let lampPowered = select(1.0, cornerMask, hasLampAxis);
  if (lamp) {
    if (in.hasSmooth != 0u && in.wear.x > 0.001) {
      brokenLamp = deformLamp(in.wear.x);
    }
    // Only shatter the housing when the vehicle itself suffered impact damage (not on a cleanly cleaved unpowered nose clip!).
    if (hasLampAxis && (u.detailSpan.x < 0.5 || in.wear.x > 0.04)) {
      brokenLamp = max(brokenLamp, smoothstep(0.15, 0.02, cornerMask));
    }
    if (brokenLamp > 0.001) {
      // Clean recessed shattered automotive headlight housing: deep black optical cavity + bold angled glass/chrome shards.
      let crackA = abs(fract(in.tex.z * 0.30 + in.tex.y * 0.44) - 0.5);
      let crackB = abs(fract(in.tex.z * 0.42 - in.tex.y * 0.28 + 0.35) - 0.5);
      let shardEdge = 1.0 - smoothstep(0.008, 0.024, min(crackA, crackB));
      let cavityBand = smoothstep(0.28, 0.78, deformNoise(in.tex * 0.32));
      let chromeShard = smoothstep(0.68, 0.84, deformNoise(in.tex * 0.26 + vec3f(1.4, 2.8, 0.6))) * smoothstep(0.35, 0.65, cavityBand);
      let deadCavity = mix(vec3f(0.004, 0.005, 0.008), vec3f(0.018, 0.021, 0.028), cavityBand);
      let brokenRefl = mix(deadCavity, vec3f(0.56, 0.60, 0.68), chromeShard * 0.82);
      let shardCol = mix(brokenRefl, vec3f(0.78, 0.84, 0.92), shardEdge * 0.62);
      albedo = mix(albedo, shardCol, brokenLamp);
      rough = mix(rough, mix(0.55, 0.10, max(shardEdge, chromeShard)), brokenLamp);
    }
  } else if (in.hasSmooth != 0u && in.wear.x > 0.001 && polished) {
      let detail = 1.0 - smoothstep(40.0, 95.0, length(in.seen));
      let worn = deformPaintSeen(albedo, in.wear.x, in.wear.y, in.tex * 0.12, detail);
      albedo = worn.albedo;
      rough = min(1.0, rough + worn.roughBoost);
      coat = worn.clearcoatKeep;
  }
  let ch = clamp(u.texOffChar.w * select(1.0, wbKnobs.fx1.x, wbKnobs.fx1.y > 0.5), 0.0, 1.0);
  if (ch > 0.001) {
    // Variegated oxidized charcoal-steel burnt wreck surface matched with hero-mesh.ts:
    // legible dark charcoal-steel, subtle heat-blued temper sheen, and matte pale calcined ash on upward faces.
    let macroN = deformNoise(in.tex * 0.08);
    let midN = deformNoise(in.tex * 0.24 + vec3f(4.3, 1.7, 6.2));
    let fineN = deformNoise(in.tex * 0.65 + vec3f(11.1, 7.4, 3.9));
    let tone = macroN * 0.50 + midN * 0.35 + fineN * 0.15;
    let bluePatch = smoothstep(0.48, 0.78, midN);
    let ashPatch = smoothstep(0.58, 0.82, macroN * 0.65 + midN * 0.35) * smoothstep(0.15, 0.65, max(n.y, 0.0));
    var scorchCol = mix(vec3f(0.064, 0.066, 0.072), vec3f(0.132, 0.136, 0.144), tone);
    scorchCol = mix(scorchCol, vec3f(0.082, 0.094, 0.122), bluePatch * 0.36);
    scorchCol = mix(scorchCol, vec3f(0.158, 0.154, 0.150), ashPatch * 0.54);
    let charEff = max(ch, select(0.0, 0.88, ch > 0.5));
    albedo = mix(albedo, scorchCol, charEff);
    rough = mix(rough, mix(mix(0.48, 0.68, 1.0 - midN), 0.86, ashPatch), charEff);
    coat *= (1.0 - charEff);
    glazed *= clamp(1.0 - charEff * 3.0, 0.0, 1.0);
    brokenLamp = max(brokenLamp, charEff);
  }
  let dbg = (u32(u.ghost) >> 1u) & 7u;
  if (dbg != 0u) {
    let dbgShade = 0.55 + 0.45 * max(dot(n, u.sun), 0.0);
    if (dbg == 1u) {
      var roleCol = vec3f(0.95, 0.50, 0.14);
      if (lining || stuff == 14u) { roleCol = vec3f(0.62, 0.14, 0.72); }
      else if (stuff == 11u || glazed > 0.25) { roleCol = vec3f(0.05, 0.92, 0.78); }
      else if (stuff == 15u || lens > 0.25) { roleCol = vec3f(1.00, 0.84, 0.06); }
      else if (detailCover > 0.25 && lens <= 0.25 && glazed <= 0.25) { roleCol = vec3f(0.12, 0.45, 0.98); }
      else if (polished) { roleCol = vec3f(0.92, 0.14, 0.18); }
      else if (stuff == 9u) { roleCol = vec3f(0.24, 0.72, 0.96); }
      else if (stuff == 12u) { roleCol = vec3f(0.22, 0.88, 0.30); }
      return vec4f(roleCol * dbgShade, 1.0);
    }
    if (dbg == 2u) {
      let mc = materialFalseColour(stuff) * select(0.75, 1.15, polished);
      return vec4f(mc * dbgShade, 1.0);
    }
    if (dbg == 3u) {
      let baseCol = select(vec3f(0.22, 0.24, 0.28), atlasViewColour(in.own), pictured) * select(0.25, 0.25 + 0.75 * detailCover, pictured);
      return vec4f(baseCol * dbgShade, 1.0);
    }
    if (dbg == 4u) {
      return vec4f(n * 0.5 + 0.5, 1.0);
    }
    var defCol = vec3f(0.08, 0.09, 0.12) * dbgShade;
    defCol = mix(defCol, vec3f(0.95, 0.18, 0.10), clamp(in.wear.x * 1.4, 0.0, 1.0));
    defCol = mix(defCol, vec3f(1.00, 0.86, 0.10), clamp((in.wear.x - 0.55) * 2.2, 0.0, 1.0));
    defCol = mix(defCol, vec3f(0.05, 0.90, 0.96), clamp(in.wear.y * 1.3, 0.0, 1.0));
    defCol = mix(defCol, vec3f(0.88, 0.14, 0.86), clamp(u.texOffChar.w, 0.0, 1.0) * 0.75);
    return vec4f(defCol, 1.0);
  }
  let worldP = in.seen + u.eye;
  var direct = max(dot(n, u.sun), 0.0);
  if (direct > 0.0) {
    // In the world's shadow where the sun's maps say so; where they cannot say, in the sun. (Read by the square normal:
    // the maps are offset along it, and a smooth one along a stair would read them inside the step.)
    let sunny = sunlit(worldP, in.facing, 0u);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let dynLamp = lamp && hasLampAxis;
  let envDim = min(tubeLights.header.w, 1.0);
  let zebraMode = smoothstep(1.2, 1.8, tubeLights.header.w);
  let studioEnvKeep = 1.0 - envDim * 0.90;
  let inSeatCabin = fromSeat && u.detail < 64.0 && u.cell < 0.2;
  let seatInteriorDim = select(1.0, 0.52, inSeatCabin);
  let sunGain = select(1.0, wbKnobs.lighting0.y, wbKnobs.fx1.y > 0.5);
  let ambGain = select(1.0, wbKnobs.lighting0.z, wbKnobs.fx1.y > 0.5);
  direct *= studioEnvKeep * select(1.0, 0.16, inCabinShell || lining) * seatInteriorDim * sunGain;
  let shadeOpen = select(open, open * ambGain, wbKnobs.fx1.y > 0.5);
  // Match hero-mesh's Style C night lift share (HERO_NIGHT_LIFT) on painted/vehicle pieces so cars don't take the
  // road-asphalt upward lift and glow self-lit at night, while loose world rubble keeps the world's full lift.
  ${STYLE_C ? `nightLiftScale = select(1.0, ${HERO_NIGHT_LIFT.toFixed(2)}, polished || hasLampAxis);` : ''}
  var col = shade(albedo, n, rd, u.sun, direct, shadeOpen, select(rough, 0.18, dynLamp), select(m.glow * (1.0 - brokenLamp), 0.0, dynLamp)) * studioEnvKeep;
  ${probe ? 'var pDiffuse = col; var pClearcoat = vec3f(0.0); var pCoatFactor = 0.0; var pEnv = vec3f(0.0);' : ''}
  // Soft diffused sky light through the front windscreen + subtle leather/alcantara wrap inside the driver cabin
  // (covering both the fine cabin interior piece AND the dark A-pillar/header shell lining seen from the seat!).
  if (inSeatCabin || (fromSeat && (inCabinShell || lining))) {
    let skyDay = mix(0.22, 1.0, g.day) * studioEnvKeep;
    let windWrap = max(dot(n, normalize(vec3f(0.35, 0.85, -0.15))) * 0.5 + 0.5, 0.0);
    let rimView = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.4);
    if (inSeatCabin) {
      let leatherSheen = vec3f(0.11, 0.12, 0.14) * (0.35 + 0.65 * windWrap) * rimView * skyDay;
      col += albedo * vec3f(0.46, 0.50, 0.56) * (0.38 + 0.62 * windWrap) * skyDay + leatherSheen;
    } else {
      // Lift dark A-pillar & windshield header lining from crushed #000 to soft matte anthracite headliner fabric.
      let linerBase = max(albedo, vec3f(0.045, 0.048, 0.054));
      col += linerBase * vec3f(0.42, 0.46, 0.52) * (0.45 + 0.55 * windWrap) * skyDay;
    }
  }
  // A lamp the picture draws shines as the picture has it: a tail lamp where it is red, brightest where it is.
  // Preserve distinct Ref-6 amber brow + twin projector/DRL hotspots at night and crisp crimson BMW L-blade tails.
  if (dynLamp) {
    var shine = vehicleLamp(in, albedo, lf, cornerMask) * (1.0 - brokenLamp);
    if (pictured) {
      let lampVis = max(lens, select(0.0, 0.85, stuff == 15u));
      let headLampVis = smoothstep(0.32, 0.82, lampVis);
      let lum = dot(albedo, vec3f(0.3, 0.6, 0.1));
      let isAmberBrow = albedo.r > albedo.g * 1.38 && albedo.g > albedo.b * 2.0;
      let headMod = headLampVis * select(mix(0.08, 1.0, smoothstep(0.04, 0.28, lum)), 1.0, isAmberBrow);
      let redPipe = smoothstep(0.56, 0.90, albedo.r);
      let isRedRear = shine.g < shine.r * 0.2;
      let redScale = mix(0.032, select(0.20, 0.34, shine.r > 5.0), redPipe);
      let rearMod = lampVis * smoothstep(0.02, 0.18, lum) * select(1.0, redScale, isRedRear);
      shine *= select(rearMod, headMod, lf.along >= 0.0);
      // Ignite BOTH dual circular optical projector lenses inside Ref-6 headlights cleanly without blooming away the U-DRLs & amber brow!
      if (lf.along > 0.35 && u.lampHead > 0.05) {
        let proj = evalFrontProjectorGlow(in.tex, in.own) * headLampVis * lampPowered * (1.0 - brokenLamp);
        if (proj > 0.001) {
          shine = max(shine, vec3f(0.94, 0.97, 1.08) * (proj * (3.3 + 2.0 * min(u.lampHead, 1.6))));
        }
      }
    }
    if (wbKnobs.fx1.y > 0.5) { shine *= wbKnobs.lamps0.x; }
    col += shine;
  }
  // Non-paint detail-atlas features (matte rubber A-pillar seals, frit borders, dark grilles, mirror stalks, lamp rims)
  // have detailCover > 0 over a painted cell and must not receive glossy clearcoat glare, except metallic badges!
  let paintCoat = coat * (1.0 - detailCover * 0.90 * (1.0 - lens) * (1.0 - procBadgeHit * 0.85)) * select(1.0, 0.18, fromSeat);
  if (polished && !lining && paintCoat > 0.001) {
    let coated = select(carPaint(col, in.facing, rd, direct), clearCoat(col, albedo, n, rd, direct, open, nSpread), soft);
    let nextCol = mix(col, coated, paintCoat);
    ${probe ? 'pClearcoat += max(nextCol - col, vec3f(0.0)); pCoatFactor = paintCoat * select(1.0, wbKnobs.paint0.z, wbKnobs.fx1.y > 0.5); pEnv += max(nextCol - col, vec3f(0.0));' : ''}
    col = nextCol;
  }
  // A lamp the picture draws is under a curved glossy clear polycarbonate cover (#262): strong Fresnel reflections of
  // sky and studio LEDs + crisp specular highlight; DRL/brow emission strictly requires electrical power (lampPowered > 0.5)
  // so severed nose clips and smashed corners go immediately dark!
  if (pictured && lens > 0.05 && !lining && !fromSeat && ch <= 0.5 && brokenLamp < 0.95) {
    let facingEye = clamp(dot(-rd, n), 0.0, 1.0);
    let lensFresGain = select(1.0, wbKnobs.lamps0.z, wbKnobs.fx1.y > 0.5);
    let envGain = select(1.0, wbKnobs.lamps0.w, wbKnobs.fx1.y > 0.5);
    let drlGain = select(1.0, wbKnobs.lamps0.y, wbKnobs.fx1.y > 0.5);
    let fres = clamp((0.09 + 0.72 * pow(1.0 - facingEye, 3.0)) * lensFresGain, 0.0, 1.0);
    let specAA = 1.0 / (1.0 + nSpread * nSpread * 16.0);
    let lensEnv = streetEnv(reflect(rd, n), open, 0.025) * studioEnvKeep * envGain;
    col = mix(col, lensEnv, fres * lens * (1.0 - brokenLamp));
    let lensSpec = vec3f(pow(max(dot(n, normalize(u.sun - rd)), 0.0), 220.0) * direct * 2.1 * specAA * lens * (1.0 - brokenLamp) * lensFresGain);
    col += lensSpec;
    ${probe ? 'pEnv += lensEnv * (fres * lens * (1.0 - brokenLamp)) + lensSpec; pClearcoat += lensSpec;' : ''}
    let powerOn = smoothstep(0.10, 0.60, lampPowered) * (1.0 - brokenLamp);
    let hi = max(albedo.r, max(albedo.g, albedo.b));
    let neutral = 1.0 - smoothstep(0.12, 0.3, (hi - min(albedo.r, min(albedo.g, albedo.b))) / max(hi, 0.001));
    let studioDark = smoothstep(0.35, 0.80, envDim);
    let drlBoost = mix(0.38, 1.40, studioDark) * drlGain;
    col += albedo * (smoothstep(0.42, 0.72, detailLum) * neutral * lens * drlBoost * powerOn);
    if (studioDark > 0.01 && u.lampHead <= 0.05 && hasLampAxis && powerOn > 0.01) {
      let amberBrow = smoothstep(0.28, 0.60, albedo.r) * smoothstep(1.30, 1.85, albedo.r / max(albedo.g, 0.005)) * smoothstep(2.0, 4.0, albedo.g / max(albedo.b, 0.003));
      if (lf.along > 0.35 && amberBrow > 0.01) {
        col += vec3f(1.38, 0.36, 0.018) * (amberBrow * lens * studioDark * powerOn * drlGain);
      }
      if (lf.along < -0.35) {
        let redPipe = smoothstep(0.40, 0.85, albedo.r) * smoothstep(2.0, 4.5, albedo.r / max(albedo.g, 0.005));
        col += vec3f(1.0, 0.025, 0.012) * ((0.18 + 1.15 * redPipe) * lens * studioDark * powerOn * drlGain);
      }
    }
  }
  // Subtle night rear license-plate lamp illumination so CA plate stays readable without glowing like a backlit screen.
  if (pictured && u.lampHead > 0.05 && hasLampAxis && lf.along < -0.68 && lf.across < 0.30 && lf.faceFwd < -0.45 && detailCover > 0.45 && detailLum > 0.28 && ch <= 0.5) {
    col += albedo * (0.18 * min(u.lampHead, 1.0));
  }
  // A pane the picture draws on a cell that is not glass: dark, and mirroring the street as the glass beside it does.
  if (glazed > 0.0) {
    let pn = litBy(in, rd);
    let glass = looks.material[11];
    let gReflGain = select(1.0, wbKnobs.glass0.z, wbKnobs.fx1.y > 0.5);
    let envGain = select(1.0, wbKnobs.lamps0.w, wbKnobs.fx1.y > 0.5);
    let gMir = clamp(paneMirror(rd, pn, true) * gReflGain, 0.0, 1.0);
    let glassStudioMir = clamp(mix(gMir, mix(0.28, 0.92, pow(1.0 - clamp(dot(-rd, pn), 0.0, 1.0), 3.0)) * gReflGain, smoothstep(0.2, 0.8, envDim)), 0.0, 1.0);
    let gEnv = streetEnv(reflect(rd, pn), open, 0.045) * gMir * studioEnvKeep * envGain + evalTubeGlass(worldP, pn, rd, glassStudioMir);
    let seenIn = albedo * 0.2 * studioEnvKeep + shade(glass.colour, pn, rd, u.sun, direct * studioEnvKeep, shadeOpen, glass.rough, 0.0) * (0.1 * studioEnvKeep) + gEnv;
    col = mix(col, seenIn, glazed);
    ${probe ? 'pEnv = mix(pEnv, gEnv, glazed);' : ''}
  }
  if (g.weather.z > 0.0 && envDim < 0.95) {
    let townPool = pieceTownLamps(worldP, n);
    if (townPool > 0.0) {
      let townAdd = albedo * vec3f(1.0, 0.78, 0.48) * townPool * g.weather.z * 1.5 * (1.0 - envDim);
      col += townAdd;
      ${probe ? 'pDiffuse += townAdd;' : ''}
    }
  }
  if (localLights.info.x > 0u) {
    let charDamp = select(1.0, 1.0 - ch * 0.52, ch > 0.25);
    let ptGain = select(1.0, wbKnobs.lighting1.x, wbKnobs.fx1.y > 0.5);
    let localAdd = evalLocalLights(worldP, n, rd, albedo, rough, select(0.0, paintCoat, polished), 0.0) * (charDamp * ptGain);
    col += localAdd;
    ${probe ? 'pDiffuse += localAdd;' : ''}
  }
  if (tubeLights.header.x > 0.5 && !lining && !inCabinShell && !inSeatCabin) {
    let coatGain = select(1.0, wbKnobs.paint0.z, wbKnobs.fx1.y > 0.5);
    let metGain = select(1.0, wbKnobs.paint1.x, wbKnobs.fx1.y > 0.5);
    let tubeCoat = (select(0.0, paintCoat, polished) + select(0.0, lens * 0.92 * (1.0 - brokenLamp), pictured && lens > 0.05 && !fromSeat)) * coatGain;
    let tubeMet = clamp(select(0.0, 0.78, (stuff == 12u || stuff == 13u) && lens <= 0.05) * metGain, 0.0, 1.0);
    let tubeRough = select(rough, 0.14, pictured && lens > 0.05);
    let tubeAdd = evalTubeLights(worldP, n, rd, albedo, tubeRough, tubeMet, clamp(tubeCoat, 0.0, 2.5), nSpread);
    col += tubeAdd;
    ${probe ? 'pEnv += tubeAdd; pClearcoat += tubeAdd * clamp(tubeCoat, 0.0, 1.0); pCoatFactor = max(pCoatFactor, clamp(tubeCoat, 0.0, 2.5));' : ''}
  }
  // True Class-A automotive Zebra surfacing dome (zebra-tunnel preset): crisp high-contrast contour bands over paint & lenses!
  if (zebraMode > 0.01 && !lining && !inCabinShell && (polished || (pictured && lens > 0.05))) {
    let zBand = evalZebraDome(reflect(rd, n), nSpread);
    let zWeight = zebraMode * select(0.86, 0.94, paintCoat > 0.5);
    col = mix(col, zBand, zWeight * (1.0 - detailCover * 0.65 * (1.0 - lens)));
  }
  let lin = max(col, vec3f(0.0));
  if (GHOST && (u.ghost & 1) != 0) {
    // Every other pixel, in a grain that drifts upward, and paler: the world shows through.
    let p = vec2u(in.pos.xy);
    ${probe ? '' : 'if (((p.x + p.y + u32(in.at.y * u.cell * 4.0)) & 1u) == 0u) { discard; }'}
    return vec4f(mix(lin, vec3f(0.85, 1.15, 1.45), 0.45) * behindPane(in), 1.0);
  }
  let finalHdr = lin * behindPane(in);
  ${probe ? `let pSlot = findProbeSlot(in.pos.xy);
  if (pSlot >= 0) {
    let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
    if (abs(in.pos.z - zBuf) <= max(1e-6, zBuf * 2e-3)) {
      let ps = u32(pSlot);
      probeOut[ps].albedoRough = vec4f(albedo, rough);
      probeOut[ps].diffuseSource = vec4f(pDiffuse, 3.0);
      probeOut[ps].clearcoat = vec4f(pClearcoat, pCoatFactor);
      probeOut[ps].envContact = vec4f(pEnv, 1.0);
      probeOut[ps].transOpacity = vec4f(0.0, 0.0, 0.0, 1.0);
      probeOut[ps].hdrVoid = vec4f(finalHdr, 0.0);
      probeOut[ps].info = vec4f(1.0, f32(in.kind), in.pos.z, 0.0);
    }
  }` : ''}
  return vec4f(finalHdr, 1.0);
}
@fragment fn fs(in: Out) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return evalSolid(in);
}
@fragment fn fs_vel(in: Out) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return PieceVelOut(evalSolid(in), pieceVel(in));
}
// A pane of a body's glass, the face of it that looks at the eye (one face a pane, from inside or out). Two passes,
// so that panes need no order among themselves: what is already drawn behind is multiplied by what comes through
// (fs_tint), then what the pane adds of itself goes on top (fs_glint). Both in the picture's own terms, after tone().
// Glass is drawn unculled, and which of its faces is a pane is said here.
// Of a thing of finer cells seen from outside it, the panes are its smooth faces, those that look out of it, from
// whichever side they are seen (#257): they are drawn where their moved corners put them, so that which way one looks
// is not its square normal's to say (at a glance half the steps of a pane's stair look away by that, and the pane was
// slats, every other step of it tinted). Its inner faces are a stair as it was cut, and are panes only from within it:
// from the seat the glass is seen by them (in.inner, whether smooth faces are on or off), and the outer ones are not drawn twice.
// A piece of the world's glass, and a finer thing before its smooth faces are made, has one face a pane, the one that
// looks at the eye.
// Whether a smooth face lies folded over its skin: the way it lies (its winding, as drawn) the other way from the way
// its smooth normal looks.
`
}
