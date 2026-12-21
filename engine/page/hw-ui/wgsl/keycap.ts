export const KEYCAP_WGSL = /* wgsl */ `
// A sculpted cap in a bore, the solid hardware-key.css paints: a truncated pyramid with four mitred faces and a
// dished top. Each face takes the one light through its own normal, so the top is the brightest, the left next, the
// right falls off and the foot is the deepest. Pressed, the whole solid slides down behind the bore's lower lip.
fn shadeKeycap(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let s = p.scale;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  let low = (p.flags & LOW_KEY) != 0u;
  let primary = (p.flags & PRIMARY) != 0u;
  let isActive = (p.flags & 2u) != 0u;
  let hover = (p.flags & HOVER) != 0u;
  let keyLvl = keyLevel(amb);
  let sg = sdGrad(p.q, p.b, p.r, p.ch);
  // Outside the bore: the plate's lip under it, and the focus ring.
  let ring = (1.0 - smoothstep(0.0, 1.5 * s, abs(sd - 1.5 * s))) * select(0.0, 1.0, (p.flags & 8u) != 0u);
  let lipLine = 1.0 - smoothstep(0.2 * s, 0.75 * s, abs(sd - 0.7 * s));
  // The accent insert of a resin set is lit from below: its light leaves by the middle of the lower edge, in the colour
  // of the resin it came through, and fades on the plate. The top and the sides stay dark gasket.
  var insert = vec3f(0.0);
  if (TRANSLUCENT && primary && T.primary.a > 0.05) {
    let across = p.q.x / max(p.b.x, 1.0);
    let lit = ledColor(vec4f(0.0), 0u, p.px);
    let dye = T.primary.rgb / max(max(T.primary.r, T.primary.g), max(T.primary.b, 1e-3));
    insert = dye * max(lit.r, max(lit.g, lit.b)) * T.led2.a * smoothstep(0.32, 0.96, p.q.y / max(p.b.y, 1.0)) * exp(-across * across * 2.4)
      * select(1.0, 0.25, (p.flags & DISABLED) != 0u);
  }
  o.glow = vec3f(ring) * 1.4 + insert * 0.085 * exp(-max(sd, 0.0) / (1.45 * s)) * (1.0 - smoothstep(1.6, 3.8, sd / s));
  o.shade = 0.0;
  if (sd >= 0.5) {
    o.col = (vec3f(0.55) + T.plate.rgb) * keyLvl;
    o.cov = lipLine * max(sg.y, 0.0) * min(select(0.17, 0.46, hover) + 0.6 * hwLuma(T.plate.rgb), 0.9);
    return o;
  }

  // The cap's box at rest: a seam all round it, and a lamp's slot below it when the key has one.
  let short = 2.0 * min(p.b.x, p.b.y) / s;
  let gap = clamp(short * 0.085, 1.6, select(3.0, 3.3, primary)) * select(1.0, 0.75, low) * s;
  let slot = select(0.0, 6.0 * s, (p.flags & SLOT) != 0u);
  let cb = max(p.b - vec2f(gap, gap + slot * 0.5), vec2f(1.0));
  // A key whose whole box moves in the page says so with a smaller depth: the rest of the travel is the cap's.
  let sink = T.capOptics.y * s * p.press * clamp(p.depth / (4.0 * s), 0.0, 1.0);
  let cq = p.q + vec2f(0.0, slot * 0.5 - sink);
  let cr = max(p.r - gap, 0.0);
  let cch = max(p.ch - gap * 0.4, 0.0);
  // What has gone under the lower lip is hidden by it.
  let under = cq.y - cb.y + max(sink - 2.0 * s, 0.0);
  let csd = max(max(sdShape(cq, cb, cr, cch), under), sd + s);

  // A colour on the key is what its cap is moulded in, unless it names the lamp's.
  let lampTint = (p.flags & LAMP_TINT) != 0u;
  let moulded = p.color.a > 0.5 && !lampTint;
  let lampColor = select(vec4f(0.0), p.color, lampTint);
  let guided = (p.flags & GUIDED) != 0u;
  let lamp = select(vec2f(-cb.x + 8.0 * s, 0.0), (vec2f(p.value, p.emitterY) * 2.0 - 1.0) * p.b, guided);
  let delta = (p.q - lamp) / s;
  var lampLight = vec3f(0.0);
  if (p.led > 0.0) { lampLight = ledColor(lampColor, p.flags, p.px) * p.led; }

  var col = vec3f(0.0);
  if (csd > -0.5) {
    // The bore: a dark well, darkest under its upper lip and where the cap leaves no room for light.
    let depthIn = (p.q.y + p.b.y) / s;
    let shut = 0.30 + 0.45 * smoothstep(1.0, 9.0, depthIn);
    col = shadeSocket(p, sd, sg, amb, 0.0) * shut * select(0.62, 0.95, hwLuma(T.plate.rgb) > 0.5);
    let spill = delta / vec2f(max(p.b.x / s * 0.55, 4.0), 5.0);
    col += lampLight * T.led2.a * 0.30 * exp(-dot(spill, spill));
    col *= 1.0 - 0.45 * exp(-max(csd, 0.0) / s);
  }
  // Light of the other keys crosses the joint along the polished edge of the bore; the gasket below it takes the rest.
  var received = vec3f(0.0);
  if (TRANSLUCENT && T.cap.a > 0.05 && !primary) { received = illumination(p.px); }
  col += received * (0.06 + 0.24 * (1.0 - smoothstep(0.0, 1.12, abs(sd / s + 0.5))));
  o.col = col + insert * 0.30 * exp(-max(csd, 0.0) / (2.0 * s));
  o.cov = coverage(sd);
  let inCap = coverage(csd);
  if (inCap <= 0.0) { return o; }

  // The pyramid. The radius of the key carries the facet it was cut with; a tiny or a square key still gets one.
  let facet = clamp(p.r / s - 4.0, 0.11 * short, 0.17 * short) * select(1.0, 0.7, low) * s;
  let wT = max(facet * 0.6 - 0.6 * s, 1.2 * s);
  let wS = max(facet - 0.8 * s, 1.8 * s);
  let wB = facet * 1.5 - 0.8 * s;
  let fb = max(cb - vec2f(wS, (wT + wB) * 0.5), vec2f(0.5));
  let fq = cq - vec2f(0.0, (wT - wB) * 0.5);
  let fr = min(facet * 0.9, min(fb.x, fb.y));
  let faceSd = sdShape(fq, fb, fr, cch);
  let wall = smoothstep(-0.5, 0.5, faceSd);
  let tx = (cb.x - abs(cq.x)) / wS;
  let upper = cq.y < (wT - wB) * 0.5;
  let ty = select((cb.y - cq.y) / wB, (cq.y + cb.y) / wT, upper);
  let ease = 0.16 + 0.5 / wS;
  let mitre = smoothstep(-ease, ease, tx - ty);
  let slope = mix(vec2f(0.55 * sign(cq.x), 0.0), vec2f(0.0, select(0.85, -0.50, upper)), mitre);
  // The dish leans in from every side, so it is brightest at the side far from the lamp.
  let u = fq / fb;
  let n = normalize(vec3f(mix(-u * select(0.10, 0.07, low), slope, wall), 1.0));
  let toKey = 0.10 + max(dot(n, KEY_N), 0.0);
  // Down in the bore a face sees the lamp and little of the room, so it falls off faster than the open dish.
  let facesKey = mix(toKey, toKey * toKey * 1.15, wall);
  let faceOut = sdGrad(fq, fb, fr, cch);
  // The dish overhangs the top of the foot, less so where the resin is lit from below, and a face darkens to the bore.
  let overhang = select(0.26, 0.12, TRANSLUCENT && primary && T.primary.a > 0.05);
  let ao = 1.0 - wall * (overhang * max(faceOut.y, 0.0) * exp(-max(faceSd, 0.0) / (2.2 * s)) + 0.12 * max(slope.x, 0.0));

  let glaze = T.capSigma.a;
  let capTrans = select(select(T.cap.a, T.primary.a, primary), 0.0, moulded || !TRANSLUCENT);
  var capBase = select(T.cap.rgb, T.primary.rgb, primary);
  if (moulded) { capBase = p.color.rgb; }
  // The accent insert is a second thickness of dyed resin.
  if (primary && capTrans > 0.05 && capTrans < 0.7) { capBase *= mix(vec3f(1.0), capBase, 0.85); }
  let rough = select(T.capOptics.x, 0.5, moulded);
  let frCap = schlick(vec3f(0.04), n.z);
  // What a pale cap and a pale case throw back into the seam.
  let bounce = wall * (0.03 + 0.10 * hwLuma(capBase) + 0.20 * hwLuma(T.plate.rgb));
  let light = amb * mix(0.55, 0.40 - 0.30 * max(slope.y, 0.0), wall) + vec3f((facesKey + bounce) * keyLvl);
  let env = envSpec(p.px, n, rough, p.depth + 10.0 * s, amb) * frCap * (1.0 - rough * 0.6);
  // A dyed plastic is deeper where less light reaches it. Without this the display curve bleaches a vivid cap.
  let vivid = select(vec3f(1.0), mix(vec3f(1.56, 1.30, 0.92), vec3f(1.12, 0.66, 0.95), glaze), primary && !moulded);
  var cap = (capBase * vivid * light * (vec3f(1.0) - frCap) + env + keySpec(n, max(rough, 0.42), vec3f(0.04)) * keyLvl) * ao;
  if (TRANSLUCENT && capTrans > 0.05) {
    let clear = capTrans > 0.7;
    let gl = glass(p.px, n, T.capOptics.z, mix(0.6, 1.2, wall), p.depth, T.capOptics.x, T.capSigma.rgb);
    opticalOffset = gl.tdir.xy * inCap;
    transmissionWeight = 0.14 * capTrans * inCap;
    // The switch's stem under the cap: a cross in a round boss, sharp through clear resin and a shade through frosted.
    let sq = abs(fq) / max(min(fb.x, fb.y), 1.0);
    let blur = select(0.34, 0.5 / max(min(fb.x, fb.y), 1.0), clear);
    let arms = max(1.0 - smoothstep(0.20 - blur * 0.5, 0.20 + blur, min(sq.x, sq.y)), 0.0) * (1.0 - smoothstep(0.62 - blur * 0.5, 0.62 + blur, max(sq.x, sq.y)));
    let boss = 1.0 - smoothstep(0.0, 0.10 + blur, abs(length(sq) - 0.80));
    if (clear) {
      // Little of a clear cap is its own colour: the bore shows through it, and its edges carry the light.
      let floorSeen = col * 0.5 + (vec3f(0.006) + gl.col * 0.10) * (1.0 - 0.6 * wall);
      let post = vec3f(0.075, 0.088, 0.105) * light;
      var body = mix(floorSeen, post, max(arms, 0.6 * boss) * (1.0 - wall));
      body += capBase * light * select(0.085, 0.42, primary) * mix(1.0, 1.55, wall);
      cap = body + env + keySpec(n, 0.42, vec3f(0.04)) * keyLvl * mix(0.32, 1.0, wall) * ao;
    } else {
      // Frosted resin scatters the light back in its own colour from inside; a face is a thicker wall of it.
      let body = capBase * light * RESIN_SCATTER * mix(vec3f(1.0), 0.45 + 0.55 * capBase / max(max(capBase.r, capBase.g), max(capBase.b, 1e-3)), wall);
      var through = gl.col * 0.12 + body * select(KEY_RETURN, TAB_RETURN, low) * select(1.0, 1.16, isActive || primary);
      through *= 1.0 - select(0.36, 0.28, primary) * max(arms, 0.55 * boss) * (1.0 - wall);
      cap = mix(cap, through * (vec3f(1.0) - frCap) + env + keySpec(n, rough, vec3f(0.04)) * keyLvl * 0.5, capTrans / 0.55) * ao;
      // Light that entered at the lamp's side leaves by the far edge.
      let leaving = max(-dot(faceOut, KEY_N_XY), 0.0) * exp(-max(-csd, 0.0) / (1.6 * s));
      cap += capBase * leaving * 0.35 * keyLvl;
    }
    // The key's own lamp warms the resin round it.
    let warm = delta / vec2f(max(p.b.x / s * 0.5, 6.0), 9.0);
    cap += lampLight * exp(-dot(warm, warm)) * (0.035 + 0.05 * wall);
    // Lamps of the other keys reach this one through the case, at its foot.
    // The outer edge catches most of it, the edge round the dish a weaker copy, the dish itself next to none.
    let heel = 1.0 - smoothstep(0.0, 1.8, abs(csd / s + 0.85));
    let shoulder = 1.0 - smoothstep(0.25, 2.4, abs(faceSd / s + 0.6));
    cap += received * vec3f(1.04, 0.90, 0.68) * (0.05 + 0.60 * wall + 2.4 * heel + 1.2 * shoulder) * select(1.0, 0.25, p.led > 0.0);
    cap += insert * vec3f(1.05, 0.88, 0.52) * (0.17 * wall + 0.26 * exp(min(csd, 0.0) / (2.0 * s)));
    if (!primary) { cap *= max(coverLight(p.px.y), 0.68); }
  } else {
    // A lamp below an opaque cap only grazes the face that looks at it.
    let graze = delta / vec2f(max(p.b.x / s * 0.55, 4.0), 7.0);
    cap += (capBase + vec3f(0.04)) * lampLight * exp(-dot(graze, graze)) * wall * max(slope.y, 0.0) * 0.30;
    // The latched key of a dark bank sits a shade lighter, lamp or no lamp.
    cap += vec3f(select(0.0, select(0.008, 0.031, low), isActive && hwLuma(capBase) < 0.06) * (1.0 - wall)) / max(F.exposure, 1e-3);
    cap *= 1.0 + (0.05 - 0.04 * glaze) * (hash21(floor(p.q)) - 0.5);
  }
  if (glaze > 0.0 && !moulded) {
    // A glaze is a mirror: the softbox lies across the dish with a hard edge, and runs down the lit faces.
    let across = dot(u, vec2f(0.36, 0.93));
    let pane = (1.0 - smoothstep(-0.40, -0.40 + 1.6 * s / fb.y, across)) * (1.0 - wall);
    cap = cap * 1.3 + vec3f(0.14 * pane + 0.10 * wall * max(0.0, -slope.y - 0.4 * slope.x)) * keyLvl * glaze;
  }
  // The two eased edges: round the dish, and the cap's own outline where it faces the light.
  let edgeW = max(0.55 * s, 0.6);
  let ridge = 1.0 - smoothstep(0.3 * edgeW, 1.5 * edgeW, abs(faceSd + 0.4 * edgeW));
  let catches = 0.42 + 0.58 * max(dot(faceOut, KEY_N_XY), 0.0);
  cap += (capBase * 0.30 + vec3f(select(0.030, 0.075, capTrans > 0.7))) * ridge * catches * keyLvl;
  let side = sdGrad(cq, cb, cr, cch);
  let facing = max(dot(side, KEY_N_XY), 0.0);
  let rim = 1.0 - smoothstep(0.4 * s, 1.3 * s, -csd);
  cap += (capBase * 0.35 + vec3f(0.050)) * (rim * (0.25 + 0.75 * facing) * facing * keyLvl);
  // Down in the bore the plate's upper lip shades the cap's far edge, and the bore all of its outline.
  cap *= 1.0 - p.press * (0.09 + 0.42 * exp(-max(cq.y + cb.y, 0.0) / (3.0 * s)) + 0.35 * exp(min(csd, 0.0) / (1.5 * s)));
  if (hover) { cap *= 1.0 + 0.30 * (1.0 - p.press); }
  if ((p.flags & DISABLED) != 0u) {
    // A key that does nothing is out of the light, whatever it is made of.
    cap = mix(cap, vec3f(hwLuma(cap)), 0.55) * 0.25 + vec3f(0.009) * keyLvl;
  }
  o.col = mix(o.col, cap, inCap);
  return o;
}
`
