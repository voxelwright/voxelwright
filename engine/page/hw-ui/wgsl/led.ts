export const LED_WGSL = /* wgsl */ `
/** A colour at full strength: its hue, whatever power was on it. */
fn fullHue(c: vec3f) -> vec3f { return c / max(max(c.r, max(c.g, c.b)), 1e-4); }

/**
 * An emitter behind its lens. e runs from 0 at the lens's edge to 1 over the die, n is the lens's own curve.
 * Dark, it is smoked in the lamp's colour and still catches the room. Lit, the edge is the pure colour and the die
 * burns through it. Levels are shares of the display's white, so a lamp reads the same by day and by night.
 */
fn lampLens(dark: vec3f, lit: vec3f, power: f32, e: f32, n: vec3f, amb: vec3f) -> vec3f {
  let white = 1.0 / max(F.exposure, 1e-3);
  let key = keyLevel(amb);
  let smoked = (dark * mix(0.080, 0.140, e) + vec3f(0.009)) * (0.45 + 0.75 * max(dot(n, keyN()), 0.0)) * key;
  let sheen = keySpec(n, 0.42, vec3f(0.04)) * (0.14 * key);
  // The eye takes half the power for most of the light.
  let drive = power * (1.6 - 0.6 * power);
  let die = e * e;
  // The display's curve pales a bright colour, so the dye is a little purer than the lamp's name. Green and cyan are
  // bright at less power than red: driven as hard they would clip toward white.
  let bright = hwLuma(lit);
  let burn = pow(lit, vec3f(1.12)) * mix(0.95 - 0.40 * bright, 2.0 - 1.3 * bright, die) + vec3f(0.12 * die * die);
  return smoked * (1.0 - 0.6 * drive) + sheen + burn * (drive * white);
}

/** How much of a lamp's light lands sd px outside its slot: near, soft, and gone inside the quad's margin. */
fn lampSpill(sd: f32, scale: f32) -> f32 {
  let d = max(sd, 0.0) / scale;
  return (0.62 * exp(-d / 1.3) + 0.38 * exp(-d / 3.6)) * (1.0 - smoothstep(4.0, 8.6, d));
}

/** Adds the light a lamp throws on its plate. A pale plate cannot get brighter, so there the light colours it. */
fn spillOnPlate(o: ptr<function, Shaded>, lit: vec3f, power: f32, fall: f32) {
  let white = 1.0 / max(F.exposure, 1e-3);
  let pale = (1.0 - T.plate.a) * smoothstep(0.25, 0.75, hwLuma(T.plate.rgb));
  (*o).glow += lit * (power * fall * mix(0.13, 0.17, pale) * white);
  (*o).shade = max((*o).shade, power * fall * 0.34 * pale);
}

fn shadeLed(p: Prim, amb: vec3f, isRound: bool) -> Shaded {
  var o: Shaded;
  let short = min(p.b.x, p.b.y);
  let rr = select(p.r, short, isRound);
  let sd = sdShape(p.q, p.b, rr, 0.0);
  let g = sdGrad(p.q, p.b, rr, 0.0);
  let key = keyLevel(amb);
  let white = 1.0 / max(F.exposure, 1e-3);

  // A meter's zone or a health bar keeps its colour and its power; the rest take the case's light.
  let zoned = p.color.a > 0.5;
  let power = clamp(p.led * select(T.lens.a, 1.0, zoned), 0.0, 1.0);
  var dark = fullHue(select(T.lens.rgb, p.color.rgb, zoned));
  var lit = dark;
  if (!zoned && T.led.a > 1.5) {
    // Two dies share a spectrum lens, one toward each end. The light drifts between them; the dark lens does not.
    let along = 0.5 * (p.q.x / max(p.b.x, 0.5) + p.q.y / max(p.b.y, 0.5));
    let second = fullHue(T.led2.rgb);
    lit = mix(dark, second, 0.5 + 0.5 * sin(F.time * 1.3 + (p.px.x + p.px.y) * 0.004 + along * 2.4));
    dark = mix(dark, second, 0.5 + 0.5 * along);
  }

  // The slot: a wall all round, the upper one in its own shade, the lower one turned to the light. It is the nearest
  // thing to a burning lens, so it is never darker than the plate beyond it.
  let wall = clamp(short * 0.24, 0.4, 1.1 * p.scale);
  let facing = clamp(0.35 + 0.65 * (g.y * 0.85 + g.x * 0.5), 0.0, 1.0);
  let slot = (T.plate.rgb * mix(0.035, 0.16, facing) + vec3f(0.002)) * key + lit * (power * 0.52 * white);

  let inner = sd + wall;
  let reach = max(min(short - wall, 4.0 * p.scale), 0.5);
  let e = clamp(-inner / reach, 0.0, 1.0);
  let n = normalize(vec3f(g * ((1.0 - e) * 0.85), 1.0));
  var lens = lampLens(dark, lit, power, smoothstep(0.0, 1.0, e), n, amb);
  // The upper lip shades the lens under it.
  let lip = 1.0 - smoothstep(0.0, 1.6 * p.scale, p.q.y + p.b.y - wall);
  lens *= 1.0 - 0.5 * lip * (1.0 - power);
  if (isRound) {
    // A dome shows the window it faces, lit or not.
    let glint = p.q / max(short, 0.5) + vec2f(0.28, 0.36);
    lens += vec3f(0.24 * exp(-dot(glint, glint) * 22.0) * key);
  }
  o.col = mix(slot, lens, coverage(inner));
  o.cov = coverage(sd);

  // The plate's own edge: a dark seam the lamp fills when it burns, and the far lip catching the light.
  let out = max(sd, 0.0) / p.scale;
  o.shade = 0.34 * (1.0 - 0.7 * power) * (1.0 - smoothstep(0.2, 1.3, out));
  o.glow = vec3f(0.045 * key * (1.0 - smoothstep(0.0, 0.7, abs(out - 0.7))) * max(0.0, g.y * 0.9 + g.x * 0.3)) * (1.0 - 0.5 * power);
  spillOnPlate(&o, lit, power, lampSpill(sd, p.scale));
  return rested(o, p);
}
`
