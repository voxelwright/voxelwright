export const CAVITY_WGSL = /* wgsl */ `
/** A milled socket: walls slope in, the floor sits in their shadow, its LED bounces off the walls. */
fn shadeSocket(p: Prim, sd: f32, g: vec2f, amb: vec3f, lit: f32) -> vec3f {
  let wallW = max(p.depth * 0.8, 2.0 * p.scale);
  let t = clamp(-sd / wallW, 0.0, 1.0);
  let n = normalize(vec3f(-g * (1.0 - t) * 1.6, 1.0));
  let ao = mix(0.32, 0.62, t);
  var floorCol = T.plate.rgb * 0.5;
  if (TRANSLUCENT && T.plate.a > 0.5) {
    // The socket has a flat, roughened floor. The street diffuses
    // through the resin instead of remaining in focus between caps.
    if (BAKE) {
      floorCol = T.plate.rgb * 0.59;
    } else {
      let transmission = pyrAt(p.px, 2.6) * exp(-T.sigma.rgb * T.optics.w);
      floorCol = T.plate.rgb * 0.59 + transmission * 0.24 / (1.0 + hwLuma(transmission) * F.exposure);
    }
  }
  var col = litDielectric(floorCol, n, 0.5, ao, p.px, p.depth + 8.0 * p.scale, amb);
  // The LED sits at the socket's south edge: tight bounce off the walls, strongest close to it.
  if (lit > 0.0) {
    let south = (p.b.y - p.q.y) / max(p.b.y * 2.0, 1.0);
    let bounce = exp(-south * 4.0) * (1.0 - t * 0.4) * T.led2.a * 2.5;
    col += ledColor(p.color, p.flags, p.px) * lit * bounce;
  }
  return col;
}

// The top of the clear console catches a broad reflection from the sky.
// Its falloff spans the bank rather than starting over on every switch.
fn coverLight(y: f32) -> f32 {
  let height = (y - F.caseTop) / max(F.caseHeight, 1.0);
  return select(1.0, 1.09 - 0.52 * smoothstep(0.12, 0.79, height), F.caseHeight > 0.0);
}

/** A well cut in a module (.vx-craft-well): its floor in the finish's own colour, shaded by the walls near the lamp. */
fn shadeRackWell(p: Prim, amb: vec3f) -> Shaded {
  let sd = sdShape(p.q, p.b, p.r, 0.0);
  let deep = -sd / p.scale;
  let ground = select(T.plate.rgb * 0.3, p.color.rgb, p.color.a > 0.5);
  let pale = paleness(ground);
  let inset = (p.q + p.b) / p.scale;
  let shade = (1.0 - mix(0.75, 0.44, pale) * exp(-inset.y / 2.4)) * (1.0 - mix(0.40, 0.16, pale) * exp(-inset.x / 2.0));
  var col = ground * shade;
  if (deep < 3.0) {
    // The walls lean in, so the far one is turned to the lamp and the cut ends in a lit lip.
    let toLamp = -dot(sdGrad(p.q, p.b, p.r, 0.0), keyXy());
    let wall = mix(ground * mix(0.22, 0.52, pale), mix(ground * mix(1.7, 0.80, pale), vec3f(1.0), 0.012), smoothstep(-0.5, 0.9, toLamp));
    col = mix(col, wall, clamp((1.6 - deep) * p.scale + 0.5, 0.0, 1.0));
    let lip = clamp((0.75 - deep) * p.scale + 0.5, 0.0, 1.0) * smoothstep(0.25, 0.85, toLamp);
    col = mix(col, vec3f(1.0), lip * mix(0.055, 0.85, pale));
  }
  opticalOffset = vec2f(0.0);
  transmissionWeight = 0.0;
  return Shaded(underLamp(col, amb), coverage(sd), vec3f(0.0), 0.0);
}

fn shadeCavity(p: Prim, amb: vec3f) -> Shaded {
  if ((p.flags & RACK) != 0u) { return shadeRackWell(p, amb); }
  transmissionWeight = 0.086 * T.plate.a;
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  if (TRANSLUCENT && (p.flags & 2048u) != 0u) {
    // A shallow socket has a frosted floor. Put the frost over the
    // traces but below the switches, where it cannot veil their lamps.
    let edge = 1.0 - smoothstep(0.8, 1.55, -sd / p.scale);
    let tilt = 0.5 - 0.25 * (p.q.x / p.b.x + p.q.y / p.b.y);
    let resin = T.plate.rgb * (0.105 + 0.095 * tilt + 0.24 * edge) * vec3f(0.95, 1.05, 1.12) + vec3f(0.010 + 0.012 * tilt + 0.036 * edge);
    return Shaded(resin / max(F.exposure, 1e-3) + illumination(p.px) * 0.07, coverage(sd) * (0.46 + 0.38 * edge), vec3f(0.0), 0.0);
  }
  let wallW = max(p.depth * 0.8, 2.0 * p.scale);
  var col: vec3f;
  if (BAKE && -sd >= wallW && p.led <= 0.0) {
    // Exact closed-form flat socket floor (n = (0,0,1), ao = 0.62, rough = 0.5 -> sh = 30).
    let floorCol = select(T.plate.rgb * 0.5, T.plate.rgb * 0.59, TRANSLUCENT && T.plate.a > 0.5);
    let kl = keyLevel(amb);
    let diff = floorCol * (amb * 0.55 + vec3f((0.35 + 0.65 * keyN().z) * kl)) * 0.62;
    let flatSpec = schlick(vec3f(0.04), keyHalf().z) * (32.0 * 0.15915494 * pow(keyHalf().z, 30.0));
    col = diff * 0.96 + (amb * (0.3 * 0.04 * 0.7) + flatSpec * kl) * 0.62;
  } else {
    let g = sdGrad(p.q, p.b, p.r, p.ch);
    col = shadeSocket(p, sd, g, amb, p.led);
    // The lip catches the light the edge faces.
    let lip = 1.0 - smoothstep(0.0, 1.5 * p.scale, -sd);
    if (lip > 0.0) { col += envSpec(p.px, normalize(vec3f(g * 1.5, 1.0)), 0.2, p.depth + 12.0 * p.scale, amb) * 0.08 * lip; }
  }
  var transmission = 0.0;
  if ((p.flags & 64u) != 0u && min(p.b.x, p.b.y) > 90.0 * p.scale) {
    if (TRANSLUCENT && T.plate.a > 0.5) {
      let depth = max(0.0, -sd / p.scale);
      let lipLight = exp(-abs(depth - 1.4) * 1.3);
      let edge = exp(-abs(depth - 11.0) * 0.10);
      col = col * (0.65 + 0.33 * edge) + T.plate.rgb * lipLight * keyLevel(amb) * 0.42;
      col += vec3f(0.015) * clamp(0.7 - p.q.y / p.b.y, 0.0, 1.0);
      col += T.plate.rgb * edge * (0.069 + 0.045 * max(0.0, -p.q.y / p.b.y)) / max(F.exposure, 1e-3);
      col *= mix(coverLight(p.px.y), 1.0, edge * 0.57);
      col += illumination(p.px) * 0.18 + vec3f(0.006, 0.012, 0.014) * max(0.0, -p.q.y / p.b.y);
      col += vec3f(0.006, 0.008, 0.005) * edge / max(F.exposure, 1e-3);
      // The centre is backed by the socket bank. The clear mounting
      // strip around its perimeter still shows the board below it.
      transmission = 0.36 * (1.0 - smoothstep(13.0, 32.0, depth));
      col += T.plate.rgb * (0.026 + (0.23 + 0.32 * edge) * transmission) / max(F.exposure, 1e-3);
    } else {
      let depth = max(0.0, -sd / p.scale);
      let coat = T.plate.rgb * (1.03 - dot(p.q / p.b, vec2f(0.08, 0.20))) / max(F.exposure, 1e-3);
      col = mix(col, coat, 0.85 * smoothstep(0.6, 2.7, depth));
    }
    let cq = (abs(p.q) - p.b) / p.scale + vec2f(12.0);
    if (max(abs(cq.x), abs(cq.y)) < 7.0) {
      col = mix(col, fastener(col, cq, p, amb), select(1.0, 0.84, TRANSLUCENT));
      transmission *= smoothstep(4.8, 6.8, length(cq));
    }
  }
  o.col = col;
  o.cov = coverage(sd) * (1.0 - transmission);
  o.glow = vec3f(0.0);
  o.shade = 0.0;
  return o;
}
`
