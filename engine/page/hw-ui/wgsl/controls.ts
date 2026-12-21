// Surfaces dispatched by the Control material in fragments.ts.
export const CONTROLS_WGSL = /* wgsl */ `
/**
 * The shadow a part throws, gone at a set reach: an exponential tail is cut off square where the part's quad ends.
 * A pale case throws light back into it, as --vx-light-cast says in the CSS.
 */
fn castShadow(sd: f32, reach: f32, strength: f32) -> f32 {
  let t = clamp(1.0 - max(sd, 0.0) / max(reach, 1.0), 0.0, 1.0);
  return strength * mix(1.0, 0.55, hwLuma(T.plate.rgb)) * t * t * t;
}

/**
 * The display curve flattens the red of a bright brass before its green, which turns it lemon. Holding the green and
 * blue back by the metal's own hue keeps it brass, and leaves chrome alone.
 */
fn warmMetal(f0: vec3f) -> vec3f { return f0 * mix(vec3f(1.0), f0 / max(f0.r, max(f0.g, f0.b)), vec3f(0.0, 0.55, 0.20)); }

/** What slides or is thrown: gunmetal beside the default brass, the build's own metal otherwise. */
fn carriageMetal() -> vec3f { return select(warmMetal(T.metal.rgb), vec3f(0.48, 0.50, 0.53), T.cheek.a > 0.5); }

/** Distance to the edge of a hex nut that stands on a corner, R from its centre to a point. */
fn nutEdge(q: vec2f, R: f32) -> f32 {
  return max(abs(q.x), 0.5 * abs(q.x) + 0.8660254 * abs(q.y)) - 0.875 * R;
}

/** A disabled control stands back into its plate as far as the CSS fades it. */
fn rested(o: Shaded, p: Prim) -> Shaded {
  let k = select(1.0, 0.62, (p.flags & DISABLED) != 0u);
  return Shaded(o.col, o.cov * k, o.glow * k, o.shade * k);
}

fn shadeKnob(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let R = min(p.b.x, p.b.y);
  let rho = length(p.q);
  let dir = select(vec2f(0.0, -1.0), p.q / rho, rho > 1e-3);
  let a = (p.value * 270.0 - 135.0) * 0.017453293;
  // Straight knurling round the skirt turns with the knob, and its teeth show on the outline.
  let teeth = max(round(2.5 * R / p.scale), 24.0);
  let flute = cos((atan2(p.q.y, p.q.x) - a) * teeth);
  let sd = rho - R + 0.5 * p.scale * (0.5 - 0.5 * flute);
  // The top is turned on a lathe, so its specular lobe follows the tangent around the face
  // and stays under the lamp whichever way the knob points.
  let r = rho / R;
  let edge = smoothstep(0.86, 0.90, r);
  let tangent = vec2f(-dir.y, dir.x);
  let grain = 0.025 * cos(4.3 * rho / p.scale) + 0.05 * (hash21(floor(p.q)) - 0.5);
  let n = normalize(vec3f(dir * (edge * 1.1 + grain) + tangent * (edge * flute * 0.45), 1.0));
  let axisLight = dot(tangent, vec2f(0.63, -0.776));
  let lobe = axisLight * axisLight;
  let gloss = 1.0 - T.metal.a;
  let fans = 0.49 * lobe + 0.40 * pow(lobe, 6.0) + 0.17 * pow(1.0 - lobe, 10.0);
  let sweep = mix(0.62, 0.15 + fans, clamp(gloss * 1.3, 0.0, 1.0)) + grain;
  let metal = warmMetal(T.metal.rgb);
  let sheen = sweep * mix(1.0, 0.30 + 0.24 * flute, edge);
  let reflected = litMetal(metal, n, T.metal.a, 1.0, p.px, p.depth + 14.0 * p.scale, amb, sheen);
  var col = reflected * (0.66 + 0.46 * sweep) * (1.0 - edge * (0.42 - 0.26 * flute)) * (0.96 - 0.17 * dir.y);
  // The chamfer between face and skirt catches the lamp along its upper left.
  let chamfer = 1.0 - smoothstep(0.0, 0.028 + 0.35 * p.scale / R, abs(r - 0.87));
  col += metal * chamfer * max(0.42 - 0.40 * dir.y - 0.22 * dir.x, 0.04) * keyLevel(amb);
  // The pointer is a slot cut in the face, dark, with a lit lower lip.
  let axis = vec2f(sin(a), -cos(a));
  let along = dot(p.q, axis);
  let off = dot(p.q, vec2f(-axis.y, axis.x));
  let slot = length(vec2f(off, max(0.0, abs(along - 0.53 * R) - R * 0.23))) - max(0.95 * p.scale, 0.058 * R);
  col = mix(col, metal * (0.62 + 0.3 * sweep) * keyLevel(amb), 0.7 * coverage(abs(slot - 0.45 * p.scale) - 0.4 * p.scale));
  col = mix(col, vec3f(0.012), coverage(slot));
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = castShadow(length(p.q - vec2f(0.0, p.depth * 0.6)) - R, p.depth * 1.4 + p.scale, 0.62);
  return rested(o, p);
}

/**
 * A bat toggle on a hex nut, as the kit's CSS draws it: a six-flat nut, a turned collar, a dark bore and a bat thrown
 * up (or right) when ON, down (or left) when OFF. Only the curved metal handle reflects nearby lights. A toggle with
 * a lamp of its own beside it has a plain collar; one without carries a diffuser ring there, dark when OFF, so even a
 * green lamp beside the switch cannot turn it on.
 */
fn shadeToggle(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let R = min(p.b.x, p.b.y);
  let rho = length(p.q);
  let on = p.value > 0.5;
  let vertical = p.b.y >= p.b.x || (p.flags & 4u) != 0u;
  let ringed = (p.flags & GUIDED) == 0u;
  let dir = select(vec2f(0.0, -1.0), p.q / rho, rho > 1e-3);
  let steel = carriageMetal();
  let key = keyLevel(amb);
  let toLight = dot(dir, KEY_N_XY);
  // The nut: a bright chamfer along each flat, and a face that takes the lamp by the way its flat looks.
  let facet = floor((atan2(dir.y, dir.x) + 0.5235988) / 1.04719755);
  let facetDir = vec2f(cos(facet * 1.04719755), sin(facet * 1.04719755));
  let flat = nutEdge(p.q, R);
  let facing = dot(facetDir, KEY_N_XY);
  let brush = 0.03 * (hash21(floor(p.q)) - 0.5);
  let chamfer = 1.0 - smoothstep(0.05 * R, 0.13 * R, -flat);
  var col = steel * (0.44 + 0.25 * facing + brush + chamfer * (0.15 + 0.21 * facing)) * key;
  // The collar stands on the nut in a dark seam and rounds over into the bore.
  let collar = coverage(rho - 0.665 * R);
  let turn = (rho / R - 0.55) / 0.115;
  let collarN = normalize(vec3f(dir * clamp(turn, -1.0, 1.0) * 1.1, 1.0));
  let collarCol = litStudioMetal(steel, collarN, max(T.metal.a, 0.3), 1.0, amb, 0.55 + 0.35 * toLight);
  col *= 1.0 - 0.8 * (1.0 - smoothstep(0.0, 0.05 * R + 0.4 * p.scale, abs(rho - 0.69 * R)));
  col = mix(col, collarCol, collar);
  let ringOff = litStudioMetal(vec3f(0.03), collarN, 0.5, 1.0, amb, 0.1);
  let ringOn = litStudioMetal(mix(T.metal.rgb, EMERALD, 0.8), collarN, 0.3, 1.0, amb, 0.3) + EMERALD * (RING_GAIN / max(F.exposure, 1e-3));
  col = mix(col, select(ringOff, ringOn, on), select(0.0, coverage(abs(rho - 0.54 * R) - 0.055 * R), ringed));
  let bore = coverage(rho - 0.44 * R);
  let wellCol = vec3f(0.006 + 0.018 * smoothstep(0.1, 0.44, p.q.y / R)) * key;
  col = mix(col, wellCol, bore);
  // The bat leaves the bore narrow and grows toward the eye. A slide's longer slot lengthens its travel.
  let up = select(vec2f(1.0, 0.0), vec2f(0.0, -1.0), vertical);
  let ext = max(max(p.b.x, p.b.y) - R, 0.0);
  let s0 = select(-0.59 * R - ext, -0.12 * R, on);
  let s1 = select(0.12 * R, 0.59 * R + ext, on);
  let along = clamp(dot(p.q, up), s0, s1);
  let tipAt = select(s0, s1, on);
  let toTip = abs(along - tipAt) / max(s1 - s0, 1e-3);
  let w = R * mix(0.33, 0.215, toTip);
  let toBat = p.q - up * along;
  let batSd = length(toBat) - w;
  // Its shadow falls down the nut below it.
  let sq = p.q - vec2f(0.0, 0.16 * R);
  let shadowSd = length(sq - up * clamp(dot(sq, up), s0, s1)) - w;
  let thrown = castShadow(shadowSd, 0.34 * R, 0.62);
  col *= 1.0 - thrown;
  let side = vec2f(-up.y, up.x);
  let across = clamp(dot(toBat, side) / w, -1.0, 1.0);
  let bn = normalize(vec3f(toBat / w, sqrt(max(1.0 - dot(toBat, toBat) / (w * w), 0.05))));
  // A polished rod: a hot line under the lamp, a dark core, and the plate's light in its lower edge.
  let lit = dot(bn.xy, KEY_N_XY);
  let rod = 0.17 + 0.95 * exp(-pow((lit - 0.42) * 3.2, 2.0)) + 0.24 * smoothstep(0.55, 0.95, -lit);
  var bat = steel * rod * key * mix(1.0, 0.45, smoothstep(0.55, 1.0, toTip));
  // The ball at the free end mirrors the lamp as one small window.
  let tip = (p.q - up * tipAt) / w;
  let glint = tip - KEY_N_XY * 0.36;
  bat += vec3f((0.95 - 0.6 * T.metal.a) * exp(-(9.0 - 8.0 * T.metal.a) * dot(glint, glint))) * key;
  if (batSd < 0.5) {
    // Limit the reflection by the strip of polished metal exposed above
    // the collar. Retain the hue of bright lights without clipping white.
    let incident = envSpec(p.px, bn, 0.18, R * 1.45, amb);
    let reflected = incident / (1.0 + hwLuma(incident) * F.exposure);
    bat += reflected * schlick(steel, bn.z) * (0.16 + 0.34 * abs(across));
  }
  let batCov = coverage(batSd);
  col = mix(col, bat, batCov);
  o.col = col;
  o.cov = max(coverage(max(flat, rho - 1.02 * R)), batCov);
  // ON: the emerald bezel's halo on the plate round the collar.
  o.glow = EMERALD * (RING_GAIN * 0.12 / max(F.exposure, 1e-3)) * exp(-max(rho - R, 0.0) / (2.1 * p.scale)) * (1.0 - smoothstep(3.0, 7.0, (rho - R) / p.scale)) * select(0.0, 1.0, on) * select(0.0, 1.0, ringed);
  o.shade = max(castShadow(nutEdge(p.q - vec2f(0.0, 2.0 * p.scale), R), 6.0 * p.scale, 0.6), thrown * 0.8);
  return rested(o, p);
}

fn shadeFader(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let vertical = p.b.y > p.b.x || (p.flags & 4u) != 0u;
  // Work in a frame where the travel runs along +x.
  let q = select(p.q, vec2f(-p.q.y, p.q.x), vertical);
  let b = select(p.b, p.b.yx, vertical);
  // A slim slot, whatever the height of the row it is cut in.
  let slot = vec2f(b.x, min(b.y, 4.0 * p.scale));
  let sd = sdShape(q, slot, slot.y, 0.0);
  let g = sdGrad(q, slot, slot.y, 0.0);
  // Black acrylic behind the individual diffusers keeps the unlit
  // stops readable even when the enclosure is white ceramic.
  var col = min(vec3f(0.018), shadeSocket(p, sd, select(g, vec2f(g.y, -g.x), vertical), amb, 0.0) * 0.5);
  let carriage = select(11.0 * p.scale, min(b.x * 0.35, 29.0 * p.scale), vertical);
  let capB = vec2f(min(carriage, b.x * 0.5), select(13.0, 14.5, vertical) * p.scale);
  // Match the native range's centre travel. The carriage never extends
  // past either end of the slot at minimum or maximum.
  let pos = (2.0 * p.value - 1.0) * max(b.x - capB.x, 0.0);
  // The lamps along the floor: each a lens in its own colour until the cap has passed it.
  let count = max(1.0, round(2.0 * b.x / (14.0 * p.scale)));
  let pitch = 2.0 * b.x / count;
  let cell = (fract((q.x + b.x) / pitch) - 0.5) * pitch;
  let lens = vec2f(pitch * 0.5 - p.scale, max(slot.y - 2.5 * p.scale, 0.5 * p.scale));
  let lensCov = coverage(sdShape(vec2f(cell, q.y), lens, min(0.8 * p.scale, lens.y), 0.0)) * coverage(sd + p.scale);
  let lamp = ledColor(p.color, p.flags, p.px);
  let lit = step(q.x, pos);
  let core = 1.0 - 0.45 * abs(q.y) / lens.y;
  let dark = vec3f(0.012) * keyLevel(amb) + lamp * 0.022;
  col += lamp * lit * 0.012 * (1.0 - lensCov);
  col = mix(col, mix(dark, lamp * (0.62 * core) + vec3f(0.10 * core * min(1.0, hwLuma(lamp))), lit), lensCov);
  // The carriage cap: two ribbed slopes down to a cut with a painted witness line in it. Of the two, the
  // one that looks back at the lamp is the bright one.
  let tq = q - vec2f(pos, 0.0);
  let tsd = sdShape(tq, capB, 2.6 * p.scale, 0.0);
  let tg = sdGrad(tq, capB, 2.6 * p.scale, 0.0);
  let at = tq.x / capB.x;
  let grip = 1.0 - smoothstep(0.78, 0.82, abs(at));
  let toLamp = select(1.0, -1.0, vertical);
  let slope = at * toLamp;
  let ribPitch = select(2.6, 3.4, vertical) * p.scale;
  let rib = cos(tq.x / ribPitch * 6.2831853) * smoothstep(1.2, 2.4, ribPitch);
  let tilt = vec3f(tg * (1.0 - smoothstep(0.0, 2.4 * p.scale, -tsd)) * 1.6 - vec2f(sign(at) * grip * 0.35, 0.0), 1.0);
  let tn = normalize(tilt);
  let tn2 = select(tn, vec3f(tn.y, -tn.x, tn.z), vertical);
  var thumb = litMetal(carriageMetal(), tn2, T.metal.a, 1.0, p.px, p.depth + 10.0 * p.scale, amb, 0.75);
  let face = select(mix(0.72, 0.30, clamp(1.0 + slope, 0.0, 1.0)), mix(1.30, 0.86, clamp(slope, 0.0, 1.0)), slope > 0.0);
  let shoulder = select(0.62, 1.25, slope < 0.0);
  thumb *= mix(shoulder, face * (1.0 + 0.34 * rib), grip) * 0.74;
  thumb += carriageMetal() * keyLevel(amb) * 0.5 * (1.0 - smoothstep(0.0, 0.8 * p.scale, abs(abs(tq.x) - 0.80 * capB.x))) * step(slope, 0.0);
  let cut = abs(tq.x) - 2.0 * p.scale;
  thumb = mix(thumb, vec3f(0.012), coverage(cut));
  thumb = mix(thumb, vec3f(0.72, 0.70, 0.65) * keyLevel(amb), coverage(cut + 1.25 * p.scale) * coverage(abs(tq.y) - capB.y + 1.5 * p.scale));
  let tc = coverage(tsd);
  opticalOffset = -tn2.xy * tc * 0.32;
  col = mix(col, thumb, tc);
  o.col = col;
  o.cov = max(coverage(sd), tc);
  o.glow = vec3f(0.0);
  let drop = p.depth * 0.5;
  let shadowQ = p.q - vec2f(0.0, drop);
  let sq = select(shadowQ, vec2f(-shadowQ.y, shadowQ.x), vertical) - vec2f(pos, 0.0);
  let room = max(min(b.y, b.x) * 0.5, 10.0 * p.scale) + p.depth * 1.5 + b.y - capB.y - drop;
  let thrown = castShadow(sdShape(sq, capB, 2.6 * p.scale, 0.0), room, 0.55);
  o.col *= 1.0 - thrown * (1.0 - tc);
  o.shade = thrown;
  return rested(o, p);
}

fn shadeRoller(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let vertical = p.b.y > p.b.x || (p.flags & 4u) != 0u;
  let q = select(p.q, vec2f(-p.q.y, p.q.x), vertical);
  let b = select(p.b, p.b.yx, vertical);
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  // A knurled barrel in a slot longer than itself. The ribs lie at equal angles round it, so they crowd
  // together toward the ends, and fade to plain metal where they fall under a pixel.
  let barrel = vec2f(b.x * 0.80, max(0.5, b.y * 0.78));
  let d = sdShape(q, barrel, min(3.0 * p.scale, barrel.y), 0.0);
  let across = clamp(q.y / barrel.y, -1.0, 1.0);
  let end = clamp(q.x / barrel.x, -0.9999, 0.9999);
  let up = sqrt(1.0 - end * end);
  let turn = (p.value - 0.5) * 2.443461;
  let pitch = 3.2 * p.scale;
  let phase = (asin(end) - turn) * barrel.x / pitch * 6.2831853;
  let fine = smoothstep(1.3, 3.0, pitch * up);
  let ridge = sin(phase) * fine;
  let nl = normalize(vec3f(end + ridge * 0.29, across * 0.45, up));
  let n = select(nl, vec3f(nl.y, -nl.x, nl.z), vertical);
  let light = litMetal(carriageMetal(), n, max(0.26, T.metal.a), 1.0, p.px, 15.0 * p.scale, amb, 0.75);
  // The lamp is up and to the left, so the hot band lies before the middle of a flat one and above it on a tall one.
  let toLamp = end * select(-1.0, 1.0, vertical);
  let band = 0.30 + 1.05 * exp(-pow((toLamp - 0.30) * 2.1, 2.0));
  let ends = smoothstep(0.0, 0.55, up);
  var col = light * band * ends * (1.0 - 0.45 * across * across) * (0.68 + 0.42 * cos(phase) * fine);
  // The index mark is cut in the barrel and rolls with it.
  let mark = abs(q.x - barrel.x * sin(turn)) - 1.5 * p.scale;
  col = mix(col, vec3f(0.012), coverage(mark));
  col = mix(col, vec3f(0.72, 0.70, 0.65) * keyLevel(amb) * (0.55 + 0.45 * up), coverage(mark + p.scale));
  // The slot is shaded under its upper lip.
  let well = vec3f(0.010) * (0.35 + 0.65 * smoothstep(0.0, 5.0 * p.scale, p.q.y + p.b.y));
  let seat = 1.0 - 0.7 * castShadow(d, 3.0 * p.scale, 1.0);
  o.col = mix(well * seat, col, coverage(d));
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return rested(o, p);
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

/**
 * A readout: dark smoked glass in a machined bezel, the same in every finish (.vx-craft-display). The bezel is cut down
 * into the plate, so its upper face is in shade and its lower one catches the lamp.
 */
fn shadeAperture(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  let white = 1.0 / max(F.exposure, 1e-3);
  let deep = -sd / p.scale;
  let rim = clamp(min(p.b.x, p.b.y) / p.scale * 0.08, 1.0, 2.0);
  let toLamp = -dot(g, KEY_N_XY);
  let bezel = mix(vec3f(0.004, 0.0045, 0.0055), vec3f(0.115, 0.128, 0.147), smoothstep(-0.25, 0.95, toLamp))
    * mix(0.45, 1.0, clamp(deep / rim, 0.0, 1.0));
  // It stays dark over a sunlit street so its legends read anywhere: the glass takes the display's white for its light,
  // not the day's. A translucent build lets a trace of the world through, capped well below grey.
  var behind = vec3f(0.0);
  if (TRANSLUCENT && T.plate.a > 0.5) { behind = min(sceneAt(p.px) * 0.05, vec3f(APERTURE_CAP)); }
  let uv = p.q / max(p.b, vec2f(1.0));
  let top = max((p.q.y + p.b.y) / p.scale - rim, 0.0);
  let lid = 1.0 - 0.72 * exp(-top / 2.6);
  // One soft window of the room, right of where a readout starts and level enough to read through.
  let across = uv.x + 0.22 * uv.y;
  let sheen = smoothstep(-0.02, 0.44, across) * smoothstep(1.02, 0.44, across);
  let smoke = mix(vec3f(0.0034, 0.0043, 0.0055), vec3f(0.0088, 0.0110, 0.0150), smoothstep(0.2, -1.0, uv.y));
  let pane = (smoke + vec3f(0.0078, 0.0083, 0.0090) * (sheen * (0.86 - 0.14 * uv.y))) * lid;
  // The display's toe takes most of a level this low, so the glass is given back about what it takes.
  let glassCol = pane * (1.9 * white) + behind * 0.3;
  o.col = mix(glassCol, bezel * keyLevel(amb) * 1.35, clamp((rim - deep) * p.scale + 0.5, 0.0, 1.0));
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}
`
