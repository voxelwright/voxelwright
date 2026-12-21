// Surfaces dispatched by the Control material in fragments.ts.
export const CONTROLS_WGSL = /* wgsl */ `
fn shadeKnob(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let R = min(p.b.x, p.b.y);
  let rho = length(p.q);
  let sd = rho - R;
  let dir = select(vec2f(0.0, -1.0), p.q / rho, rho > 1e-3);
  let phi = atan2(p.q.y, p.q.x);
  // The skirt is cut into narrow flutes. The top is turned on a lathe,
  // so its specular lobe follows the tangent around the face.
  let r = rho / R;
  let edge = smoothstep(0.84, 0.89, r);
  let flute = cos(phi * 68.0);
  let tangent = vec2f(-dir.y, dir.x);
  let grain = 0.025 * cos(4.3 * rho / p.scale) + 0.05 * (hash21(floor(p.q)) - 0.5);
  let n = normalize(vec3f(dir * (edge * 1.4 + grain) + tangent * (edge * flute * 0.26), 1.0));
  let axisLight = dot(tangent, vec2f(0.63, -0.776));
  let lobe = axisLight * axisLight;
  let sweep = 0.15 + 0.49 * lobe + 0.36 * pow(lobe, 6.0) + grain;
  let sheen = sweep * mix(1.0, 0.23 + 0.16 * flute, edge);
  let reflected = litMetal(T.metal.rgb, n, T.metal.a, 1.0, p.px, p.depth + 14.0 * p.scale, amb, sheen);
  let radiusEdge = 1.0 - smoothstep(0.0, 0.04, abs(r - 0.865));
  var col = reflected * (0.60 + 0.38 * sweep) * (1.0 - edge * 0.57) * (0.94 - 0.17 * dir.y);
  col += T.metal.rgb * radiusEdge * (0.54 - 0.38 * dir.y);
  // Engraved radial witness line, with a reflected lip.
  let a = (p.value * 270.0 - 135.0) * 0.017453293;
  let axis = vec2f(sin(a), -cos(a));
  let along = dot(p.q, axis);
  let off = abs(dot(p.q, vec2f(-axis.y, axis.x)));
  let cut = length(vec2f(off, max(0.0, abs(along - 0.59 * R) - R * 0.17))) - min(1.35 * p.scale, 0.066 * R);
  col += T.metal.rgb * (1.0 - smoothstep(0.0, p.scale, abs(cut - p.scale))) * 0.21;
  col = mix(col, vec3f(0.023) + ledColor(p.color, p.flags, p.px) * p.led, coverage(cut));
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(length(p.q - vec2f(0.0, p.depth * 0.6)) - R, p.depth, 0.5);
  return o;
}

/**
 * A machined toggle as the podium's CSS draws it: an opaque collar (34 px), a bezel ring inset 3 px, a dark well and an
 * 8 x 19 px bat thrown up when ON, dropped and foreshortened when OFF. Only the curved metal handle reflects
 * nearby lights. The ring has its own diffuser, so even a green lamp beside the switch cannot turn it on.
 */
fn shadeToggle(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let R = min(p.b.x, p.b.y);
  let rho = length(p.q);
  let on = p.value > 0.5;
  let vertical = p.b.y >= p.b.x || (p.flags & 4u) != 0u;
  let dir = select(vec2f(0.0, -1.0), p.q / rho, rho > 1e-3);
  // The collar's lip and floor: dark brushed metal.
  let collarN = bevelNormal(dir, rho - R, R * 0.14, 1.4);
  var col = litStudioMetal(T.metal.rgb * 0.3, collarN, 0.45, 1.0, amb, 0.15);
  // The bezel ring: dark and unlit OFF, emerald ON.
  let ringBand = 1.0 - smoothstep(R * 0.06, R * 0.1, abs(rho - R * 0.84));
  let rn = normalize(vec3f(dir * clamp((rho - R * 0.84) / (R * 0.1), -1.0, 1.0) * 1.2, 1.0));
  let ringOff = litStudioMetal(vec3f(0.03), rn, 0.5, 1.0, amb, 0.1);
  let ringOn = litStudioMetal(mix(T.metal.rgb, EMERALD, 0.8), rn, 0.3, 1.0, amb, 0.3) + EMERALD * (RING_GAIN / max(F.exposure, 1e-3));
  col = mix(col, select(ringOff, ringOn, on), ringBand);
  // A six-flat locknut surrounds the pivot. Keep the status diffuser
  // inside the nut so its state never depends on a scene reflection.
  let facet = floor((atan2(dir.y, dir.x) + 0.5235988) / 1.04719755);
  let facetDir = vec2f(cos(facet * 1.04719755), sin(facet * 1.04719755));
  let flat = dot(facetDir, p.q) - 0.875 * R;
  let silver = vec3f(0.65, 0.63, 0.58);
  let cut = 1.0 - smoothstep(0.0, 0.12 * R, abs(flat));
  let bevel = 0.31 - dot(facetDir, vec2f(0.12, 0.25));
  let thread = 0.51 + 0.47 * cos((rho / R - 0.71) * 43.0);
  let nut = silver * (bevel + cut * 0.24 + 0.05 * hash21(floor(p.q))) * keyLevel(amb);
  col = mix(col, nut, smoothstep(0.71, 0.83, rho / R));
  col = mix(col, silver * (0.09 + thread * (0.21 - 0.15 * dir.y)), 1.0 - smoothstep(0.08, 0.19, abs(rho / R - 0.64)));
  col = mix(col, select(ringOff, ringOn, on), 1.0 - smoothstep(0.035, 0.085, abs(rho / R - 0.54)));
  let well = 1.0 - smoothstep(R * 0.37, R * 0.49, rho);
  var wellCol = vec3f(0.01) * (amb * 0.55 + vec3f(keyLight(vec3f(0.0, 0.0, 1.0), amb))) * (0.55 + 0.45 * clamp(-p.q.y / R + 0.5, 0.0, 1.0));
  // The bat: a brushed capsule along the throw (up or +x ON). A slide's longer slot lengthens its travel.
  let up = select(vec2f(1.0, 0.0), vec2f(0.0, -1.0), vertical);
  let ext = max(max(p.b.x, p.b.y) - R, 0.0);
  let s0 = select(-0.49 * R - ext, -0.12 * R, on);
  let s1 = select(0.01 * R, 0.59 * R + ext, on);
  let along = clamp(dot(p.q, up), s0, s1);
  let tipAt = select(s0, s1, on);
  let toTip = abs(along - tipAt) / max(s1 - s0, 1e-3);
  let w = R * mix(0.321, 0.219, toTip);
  let toBat = p.q - up * along;
  let batSd = length(toBat) - w;
  let side = vec2f(-up.y, up.x);
  let across = clamp(dot(toBat, side) / w, -1.0, 1.0);
  let bn = normalize(vec3f(side * across, sqrt(max(1.0 - across * across, 0.05))));
  let grain = 0.9 + 0.1 * hash21(vec2f(floor(dot(p.q, side) / (0.5 * p.scale)), 3.0));
  var bat = litStudioMetal(vec3f(0.79, 0.78, 0.75) * grain, bn, max(T.metal.a, 0.28), 1.0, amb, 0.6 * select(1.0, 1.6, T.capOptics.w > 0.5));
  // The polished ball at the free end.
  let ball = 1.0 - smoothstep(w * 0.35, w * 0.7, length(p.q - up * (tipAt - select(-0.5, 0.5, on) * w)));
  bat *= 0.34 + 0.23 * cos(across * 5.6 + 1.0) + 0.27 * smoothstep(0.48, 0.93, abs(across));
  let tip = (p.q - up * tipAt) / w;
  let roundEnd = 1.0 - smoothstep(0.68, 1.0, length(tip));
  let polish = exp(-9.0 * dot(tip + vec2f(0.4, 0.45), tip + vec2f(0.4, 0.45)));
  bat = mix(bat, vec3f(0.085 + 0.88 * polish + 0.17 * tip.y * tip.y), roundEnd);
  if (batSd < 0.5) {
    // Limit the reflection by the strip of polished metal exposed above
    // the collar. Retain the hue of bright lights without clipping white.
    let incident = envSpec(p.px, bn, 0.18, R * 1.45, amb);
    let reflected = incident / (1.0 + hwLuma(incident) * F.exposure);
    bat += reflected * schlick(vec3f(0.79, 0.78, 0.75), bn.z) * (0.16 + 0.34 * abs(across));
  }
  bat += vec3f(ball * 0.68 * keyLevel(amb));
  // The bat's shadow falls on the well below it.
  let shadowSd = length(p.q - vec2f(0.0, 0.18 * R) - up * clamp(dot(p.q - vec2f(0.0, 0.18 * R), up), s0, s1)) - w;
  wellCol *= 1.0 - 0.6 * exp(-max(shadowSd, 0.0) / (2.0 * p.scale));
  col = mix(col, wellCol, well);
  let batCov = coverage(batSd);
  col = mix(col, bat, batCov);
  o.col = col;
  o.cov = max(coverage(max(flat, rho - R)), batCov);
  // ON: the emerald bezel's halo on the plate round the collar.
  o.glow = EMERALD * (RING_GAIN * 0.12 / max(F.exposure, 1e-3)) * exp(-max(rho - R, 0.0) / (2.1 * p.scale)) * (1.0 - smoothstep(3.0, 7.0, (rho - R) / p.scale)) * select(0.0, 1.0, on);
  o.shade = dropShadow(flat - 0.13 * R, p.scale * 2.2, 0.55);
  return o;
}

fn shadeFader(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let vertical = p.b.y > p.b.x || (p.flags & 4u) != 0u;
  // Work in a frame where the travel runs along +x.
  let q = select(p.q, vec2f(-p.q.y, p.q.x), vertical);
  let b = select(p.b, p.b.yx, vertical);
  let longThrow = vertical && b.x > 50.0 * p.scale;
  let slot = vec2f(b.x, max(b.y * 0.22, select(1.5, 3.6, longThrow) * p.scale));
  let sd = sdShape(q, slot, slot.y, 0.0);
  let g = sdGrad(q, slot, slot.y, 0.0);
  // Black acrylic behind the individual diffusers keeps the unlit
  // stops readable even when the enclosure is white ceramic.
  var col = min(vec3f(0.025), shadeSocket(p, sd, select(g, vec2f(g.y, -g.x), vertical), amb, 0.0) * 0.6);
  let carriage = select(10.0 * p.scale, min(b.x * 0.35, 29.0 * p.scale), longThrow);
  let capB = vec2f(max(b.y * 0.42, carriage), max(b.y, select(8.0, 14.5, vertical) * p.scale));
  // Match the native range's centre travel. The carriage never extends
  // past either end of the slot at minimum or maximum.
  let pos = (2.0 * p.value - 1.0) * max(b.x - capB.x, 0.0);
  let count = max(1.0, round(2.0 * b.x / (14.0 * p.scale)));
  let segment = fract((q.x / b.x + 1.0) * 0.5 * count);
  let diffuser = smoothstep(0.04, 0.10, min(segment, 1.0 - segment));
  let fill = step(q.x, pos) * (1.0 - smoothstep(0.0, slot.y, abs(q.y)));
  col += ledColor(p.color, p.flags, p.px) * max(p.led, select(0.6, 0.0, longThrow)) * fill * diffuser * 0.9;
  // The carriage cap.
  let tq = q - vec2f(pos, 0.0);
  let tsd = sdShape(tq, capB, 2.0 * p.scale, 0.0);
  let tg = sdGrad(tq, capB, 2.0 * p.scale, 0.0);
  let tn = bevelNormal(tg, tsd, 2.5 * p.scale, 2.0);
  let tn2 = select(tn, vec3f(tn.y, -tn.x, tn.z), vertical);
  var thumb = litMetal(vec3f(0.76, 0.78, 0.8), tn2, T.metal.a, 1.0, p.px, p.depth + 10.0 * p.scale, amb, 0.4);
  let ribs = select(0.63 + 0.37 * cos(tq.x * 2.4 / p.scale), 1.0, longThrow);
  thumb *= ribs * (0.86 + 0.34 * cos(tq.x / capB.x * 4.0)) * (1.0 - 0.85 * step(abs(tq.x), 0.9 * p.scale));
  if (longThrow) {
    // Two brushed flats slope away from a recessed centre cut.
    let at = abs(tq.x / capB.x);
    let edge = smoothstep(0.71, 0.84, at) * (1.0 - smoothstep(0.84, 1.0, at));
    let centre = 1.0 - smoothstep(0.06, 0.11, at);
    let knurl = cos(tq.x * 1.63 / p.scale) * (1.0 - smoothstep(0.28, 0.64, at));
    thumb = thumb * (0.76 + 0.16 * knurl) + vec3f(0.26 * edge + 0.052 * at) * keyLevel(amb);
    thumb *= 1.0 - 0.90 * centre;
  }
  let tc = coverage(tsd);
  opticalOffset = -tn2.xy * tc * 0.32;
  col = mix(col, thumb, tc);
  o.col = col;
  o.cov = max(coverage(sd), tc);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(sdShape(tq - vec2f(0.0, p.depth * 0.4), capB, 2.0 * p.scale, 0.0), p.depth, 0.4);
  return o;
}

fn shadeRoller(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let vertical = p.b.y > p.b.x || (p.flags & 4u) != 0u;
  let q = select(p.q, vec2f(-p.q.y, p.q.x), vertical);
  let b = select(p.b, p.b.yx, vertical);
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  // A knurled metal barrel turns in a recessed slot. The ends curve
  // away from the viewer, exposing the dark well above and below.
  let barrel = vec2f(b.x * 0.78, max(0.5, b.y * 0.78));
  let d = sdShape(q, barrel, min(2.0 * p.scale, barrel.y), 0.0);
  let across = clamp(q.y / barrel.y, -1.0, 1.0);
  let end = clamp(q.x / barrel.x, -1.0, 1.0);
  let phase = (q.x / (3.4 * p.scale) + p.value * 39.5) * 6.2831853;
  let ridge = sin(phase);
  let up = sqrt(max(0.001, 1.0 - end * end));
  let nl = normalize(vec3f(end + ridge * 0.29, across * 0.6, up));
  let n = select(nl, vec3f(nl.y, -nl.x, nl.z), vertical);
  let light = litMetal(vec3f(0.63, 0.64, 0.65), n, max(0.26, T.metal.a), 1.0, p.px, 15.0 * p.scale, amb, 0.45);
  let ao = (0.15 + 0.63 * up) * (1.0 - 0.56 * across * across)
    * (0.67 + 0.46 * cos(3.3 * end - 1.14)) * (1.0 - 0.7 * smoothstep(0.86, 1.0, abs(end)));
  let well = vec3f(0.008) * (0.4 + 0.6 * smoothstep(0.0, 2.0 * p.scale, -sd));
  o.col = mix(well, light * ao * (0.62 + 0.38 * cos(phase)), coverage(d));
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}

fn shadeChip(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  var n = bevelNormal(g, sd, 2.0 * p.scale, 2.0);
  let paint = select(T.primary.rgb, p.color.rgb, p.color.a > 0.5);
  let reach = p.depth + 12.0 * p.scale;
  var rough = 0.03;
  var coat = 1.0;
  var f0 = vec3f(0.04);
  var base = paint;
  if (p.finish == 1u) { rough = 0.9; coat = 0.0; }
  if (p.finish == 2u) {
    // Metallic flake: sparkling cells tinted by the paint.
    let cell = floor(p.q / (1.5 * p.scale));
    let flake = hash21(cell);
    n = normalize(n + vec3f((vec2f(hash21(cell + 3.0), hash21(cell + 5.0)) - 0.5) * 0.5, 0.0));
    f0 = mix(vec3f(0.04), paint, 0.6) * (0.7 + 0.6 * flake);
    base = paint * 0.55;
  }
  if (p.finish == 3u) {
    // Pearl: the hue drifts toward its complement as the surface turns away.
    base = mix(paint, paint.gbr * 0.9 + vec3f(0.05), (1.0 - n.z) * 3.0 + 0.12 * (p.q.x + p.q.y) / max(p.b.x + p.b.y, 1.0));
  }
  if (p.finish == 4u) { rough = 0.35; coat = 0.5; }
  if (p.finish == 5u) {
    let streak = hash21(vec2f(floor(p.q.y / (0.7 * p.scale)), 1.0));
    n = normalize(n + vec3f(0.0, (streak - 0.5) * 0.15, 0.0));
    f0 = mix(vec3f(0.04), paint, 0.8);
    base = paint * 0.4;
    rough = 0.3;
  }
  var col = litDielectric(base, n, rough, 1.0, p.px, reach, amb);
  col += envSpec(p.px, n, rough, reach, amb) * schlick(f0, n.z) * (0.4 + coat);
  // The clear coat's (or the flake's) highlight of the studio key along the chip's upper-left bevel.
  col += keySpec(n, max(rough, 0.08), f0) * keyLevel(amb) * (0.4 + coat);
  // A softbox reflected in the curved clear coat. Matte finishes scatter the strip away.
  let band = dot(p.q / p.b, vec2f(0.47, 1.0)) + 0.22;
  col += vec3f(coat * keyLevel(amb) * 0.16 * (1.0 - smoothstep(-0.02, rough, band)) * smoothstep(-1.0, -0.04, band));
  // Selected: a ring of the LED colour round the chip.
  let sel = select(0.0, 1.0, (p.flags & 2u) != 0u) * (1.0 - smoothstep(0.0, 1.2 * p.scale, abs(sd + 1.2 * p.scale)));
  col = mix(col, ledColor(vec4f(0.0), p.flags, p.px), sel);
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(sdShape(p.q - vec2f(0.0, 1.5 * p.scale), p.b, p.r, p.ch), p.depth, 0.35);
  return o;
}

// A window presents the source picture inside a physical frame. Glass above it
// samples the same picture, so resizing a lens never changes the camera crop.
fn shadeSceneWindow(p: Prim) -> Shaded {
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let rim = smoothstep(0.0, p.depth, -sd);
  let col = mix(vec3f(0.012, 0.015, 0.017), sceneAt(p.px), rim);
  return Shaded(col, coverage(sd), vec3f(0.0), 0.0);
}

fn shadeTouchGlass(p: Prim, amb: vec3f) -> Shaded {
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  let edge = 1.0 - smoothstep(0.0, p.depth, -sd);
  let n = bevelNormal(g, sd, p.depth, 1.25);
  let frost = glass(p.px, n, 1.52, 0.55, p.depth, 0.42, vec3f(0.15, 0.08, 0.04));
  let smoke = vec3f(0.022, 0.026, 0.030);
  let tint = mix(vec3f(0.4), p.color.rgb, p.color.a);
  let primary = (p.flags & PRIMARY) != 0u;
  let reflection = envSpec(p.px, n, 0.18, p.depth * 4.0, amb) * schlick(vec3f(0.04), n.z);
  let drive = max(p.press, p.led);
  // Spread the scene across the frosted back, retaining a sharp polished
  // lip. Compress highlights so a sunlit wall never erases a white legend.
  let diffuse = mix(pyrAt(p.px, 2.3), frost.col, 0.30 + 0.70 * edge);
  let scatter = diffuse / (1.0 + 1.65 * hwLuma(diffuse) * F.exposure);
  let opal = (p.flags & 16384u) != 0u;
  let backing = select(smoke, T.plate.rgb * keyLight(n, amb), opal);
  let base = mix(scatter, backing, select(0.55, 0.75, opal));
  let body = select(base, base * 0.26 + tint * 0.74, primary);
  // A narrow polish on the outside of the bevel catches the overhead light.
  // The coloured guide sits under the heel, not across the white engraving.
  let lip = 1.0 - smoothstep(0.45, 1.15, -sd / p.scale);
  let polish = lip * (0.32 - 0.11 * g.y) + 0.025 * edge;
  let heel = smoothstep(-0.18, 1.0, p.q.y / max(p.b.y, 1.0));
  let edgeLight = p.color.a * (0.006 + 0.085 * heel + 0.16 * lip);
  let col = body + reflection + tint * (edgeLight + drive * (0.23 + 0.48 * edge))
    + vec3f(polish * (1.0 + drive));
  let halo = tint * edge * (select(0.0, 0.09, primary) + drive * 0.25);
  return Shaded(col, coverage(sd), halo * (1.0 - smoothstep(0.0, p.depth * 1.8, sd)), dropShadow(sd, p.depth, 0.28));
}

fn shadeAperture(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  let lipW = 2.0 * p.scale;
  let t = clamp(-sd / lipW, 0.0, 1.0);
  let n = normalize(vec3f(-g * (1.0 - t) * 2.0, 1.0));
  // Dark smoked glass set into the plate (OLED wells, readouts, the wheel's hub): it stays dark over a sunlit street
  // so its legends read anywhere. A translucent build lets a trace of the world through, capped well below grey.
  var behind = T.plate.rgb * 0.04;
  if (TRANSLUCENT && T.plate.a > 0.5) { behind = min(sceneAt(p.px) * 0.05, vec3f(APERTURE_CAP)); }
  // The top lip shades the well.
  let top = smoothstep(0.0, 10.0 * p.scale, p.q.y + p.b.y);
  let fr = schlick(vec3f(0.04), n.z);
  // A cut rim separates the smoked readout from its surrounding plate.
  let seat = smoothstep(0.5, 1.4, -sd / p.scale);
  let edge = (1.0 - smoothstep(0.0, 0.62, abs(sd / p.scale + 0.5))) * max(g.y, 0.0);
  let col = (behind * (0.5 + 0.5 * top) + envSpec(p.px, n, 0.05, p.depth + 8.0 * p.scale, amb) * fr * 0.6)
    * mix(0.18, 1.0, seat) + vec3f(0.075 * edge * keyLevel(amb));
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}
`
