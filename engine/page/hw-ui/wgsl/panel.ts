import { BOARD_ASPECT } from '../board.ts'

export const PANEL_WGSL = /* wgsl */ `
// Fillet the intersection of the source and power banks with the centre
// stack. One continuous cut gives the step, its specular lip and its shadow
// the same profile, including the four concave corners.
fn wingedPanel(q: vec2f, b: vec2f, r: f32) -> f32 {
  let spine = sdShape(q, b * vec2f(0.67, 1.0), r, 0.0);
  let arms = sdShape(q + vec2f(0.0, b.y * 0.37), b * vec2f(1.0, 0.49), r, 0.0);
  let k = max(r * 1.6, 1.0);
  let h = max(k - abs(spine - arms), 0.0);
  return min(spine, arms) - h * h / (4.0 * k);
}

/** The light a surface gives back to show as y, its colour in the finish's CSS, under the studio's lamp; more by day. */
fn underLamp(y: vec3f, amb: vec3f) -> vec3f {
  // DEFAULT_DISPLAY_WGSL's curve, turned round.
  let a = 2.51 - 2.43 * y;
  let h = 0.59 * y - 0.03;
  return (h + sqrt(h * h + 0.56 * a * y)) / (2.0 * a) * (keyLevel(amb) / STUDIO_KEY);
}

/** How pale a finish is: a pale plate's far edge is its darker one, a dark plate's is a lighter line. */
fn paleness(c: vec3f) -> f32 { return smoothstep(0.20, 0.70, hwLuma(c)); }

/** The metal of a finish's screws, as --vx-craft-bolt: brass in resin and bronze, gunmetal in graphite, else steel. */
fn boltMetal() -> vec3f {
  let resin = T.plate.a > 0.5;
  let brass = (resin && T.trace.r > T.trace.b) || (!resin && T.plate.r > 1.6 * T.plate.b);
  let bright = mix(vec3f(0.24, 0.27, 0.31), vec3f(0.27, 0.255, 0.215), paleness(T.plate.rgb));
  let steel = select(vec3f(0.044, 0.053, 0.069), bright, resin || hwLuma(T.cheek.rgb) > 0.3);
  return select(steel, vec3f(0.39, 0.265, 0.105), brass);
}

/** A hex socket screw seated in its countersink, q from its centre in CSS px. The same drawing as the CSS's. */
fn rackScrew(under: vec3f, q: vec2f, scale: f32) -> vec3f {
  let r = length(q);
  let toLamp = dot(q / max(r, 0.01), keyXy());
  let bolt = boltMetal();
  // The cone falls away from the plate, so its far side is the one turned to the lamp.
  var col = under * mix(0.16, 0.55, smoothstep(0.9, -0.2, toLamp)) + vec3f(0.16 * smoothstep(0.0, -1.0, toLamp));
  let head = bolt * (1.0 + 0.55 * toLamp * smoothstep(1.0, 4.6, r)) + vec3f(0.11 * max(toLamp, 0.0) * smoothstep(1.6, 4.4, r));
  let seam = 1.0 - 0.62 * clamp((0.35 - abs(r - 4.6)) * scale + 0.5, 0.0, 1.0);
  col = mix(col, head, clamp((4.6 - r) * scale + 0.5, 0.0, 1.0)) * seam;
  let hex = max(abs(q.x), dot(abs(q), vec2f(0.5, 0.8660254))) - 2.1;
  let lit = clamp((0.35 - abs(hex)) * scale + 0.5, 0.0, 1.0) * max(-toLamp, 0.0);
  col = mix(col, bolt * 0.07, clamp(0.5 - hex * scale, 0.0, 1.0));
  col += (bolt + vec3f(0.12)) * (0.55 * lit);
  return mix(col, under, clamp((r - 6.3) * scale + 0.5, 0.0, 1.0));
}

/** A module's plate (.vx-craft-module): milled flat, a lit chamfer round it, laid on the rack by four screws. */
fn shadeRackPlate(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, 0.0);
  let tile = select(T.plate.rgb, p.color.rgb, p.color.a > 0.5);
  let pale = paleness(tile);
  o.glow = vec3f(0.0);
  if (sd > -1.0) {
    let contact = castShadow(sdShape(p.q - vec2f(0.0, p.depth * 0.22), p.b, p.r, 0.0), p.depth * 0.6, mix(0.62, 0.40, pale));
    let soft = castShadow(sdShape(p.q - vec2f(0.0, p.depth * 0.7), p.b, p.r, 0.0), p.depth * 1.3, mix(0.42, 0.22, pale));
    o.shade = 1.0 - (1.0 - contact) * (1.0 - soft);
    if (sd >= 0.5) { return o; }
  }
  let deep = -sd / p.scale;
  let uv = p.q / p.b * 0.5 + 0.5;
  let dark = mix(0.80 + 0.28 * T.plate.a, 0.42, smoothstep(0.0, 0.80, uv.y));
  var face = tile * mix(vec3f(dark), mix(vec3f(0.96, 0.955, 0.94), vec3f(0.88, 0.86, 0.825), uv.y), pale)
    * (1.03 - 0.06 * uv.x + (hash21(floor(p.q)) - 0.5) * mix(0.05, 0.012, pale));
  if (T.plate.a < 0.5 && pale < 0.5 && hwLuma(T.cheek.rgb) > 0.3) {
    // Forged carbon keeps its weave.
    face += vec3f(0.0016 * smoothstep(-0.4, 0.4, sin((p.q.x - p.q.y) / p.scale * 1.1107)));
  }
  if (deep < 4.0) {
    let g = sdGrad(p.q, p.b, p.r, 0.0);
    let toLamp = dot(g, keyXy());
    let away = mix(mix(tile, vec3f(1.0), 0.045), tile * 0.62, pale);
    let edge = mix(away, mix(tile, vec3f(1.0), mix(0.15, 0.8, pale)), smoothstep(-0.55, 0.85, toLamp));
    // Under the chamfer the face starts with a hairline: light below the upper one, shade above the lower one.
    let line = clamp((0.5 - abs(deep - 1.7)) * p.scale + 0.5, 0.0, 1.0);
    face = mix(face, vec3f(1.0), line * max(-g.y, 0.0) * mix(0.018, 0.7, pale));
    face *= 1.0 - line * max(g.y, 0.0) * mix(0.55, 0.10, pale);
    face = mix(face, edge, clamp((1.2 - deep) * p.scale + 0.5, 0.0, 1.0));
  }
  if ((p.flags & 64u) != 0u) {
    let cq = (abs(p.q) - p.b) / p.scale + vec2f(13.0);
    // The mirrored corner turns back, so every screw has the lamp on the same side.
    if (max(abs(cq.x), abs(cq.y)) < 7.5) { face = rackScrew(face, cq * select(vec2f(-1.0), vec2f(1.0), p.q >= vec2f(0.0)), p.scale); }
  }
  opticalOffset = vec2f(0.0);
  transmissionWeight = 0.0;
  o.col = underLamp(face, amb);
  o.cov = coverage(sd);
  return o;
}

/** The most of the display's white a pod's glass passes: white and Vermilion figures read off it over a sunlit wall. */
const POD_CAP = 0.06;
/** The same for the tachometer, whose small red figures need it darker. */
const DIAL_CAP = 0.05;

/**
 * Smoked glass, inside px in from its edge, whose outward normal is g: the weapon wheel's pane (wheel.ts) for the pods
 * round it. The street behind is bent at the ground edge, frosted, tinted and held under cap; its lamps bloom.
 */
fn smokedPane(p: Prim, inside: f32, g: vec2f, cap: f32, amb: vec3f) -> vec3f {
  let white = 1.0 / max(F.exposure, 1e-3);
  let key = keyLevel(amb);
  let deep = max(inside, 0.0) / p.scale;
  let ground = 1.0 - clamp(deep / 4.5, 0.0, 1.0);
  let steep = ground * ground;
  let n = normalize(vec3f(g * steep * 1.25, 1.0));
  let off = bent(n, T.optics.x, 22.0) * p.scale;
  let at = p.px + off;
  let soft = log2(max(p.scale, 0.5) * 2.4);
  var street = frostAt(at, soft);
  if (steep > 0.02) {
    let part = off * 0.07;
    let crisp = vec3f(pyrAt(at + part, soft - 1.6).r, pyrAt(at, soft - 1.6).g, pyrAt(at - part, soft - 1.6).b);
    street = mix(street, crisp, smoothstep(0.02, 0.35, steep) * 0.85);
  }
  street += bloomAt(at, white);
  var tint = vec3f(0.112, 0.115, 0.122);
  var body = vec3f(0.0085, 0.0090, 0.0103) * key;
  if (T.plate.a > 0.5) {
    tint = exp(-T.sigma.rgb * 0.82) * 0.56;
    body = T.plate.rgb * (0.070 * key);
  }
  var col = under((street * tint + body) * F.exposure, cap) * white;
  // The rim stands over the glass, and the ground edge takes the light.
  let toKey = dot(g, keyXy());
  col *= 1.0 - 0.62 * max(toKey, 0.0) * exp(-deep / 2.2);
  let hair = exp(-pow((deep - 0.8) * 2.2, 2.0));
  col += vec3f((max(toKey, 0.0) * 0.20 + max(-toKey, 0.0) * 0.34 + 0.05) * hair * key * 0.30)
    + min(envSpec(p.px, n, 0.12, 16.0 * p.scale, amb), vec3f(white)) * (schlick(vec3f(0.05), n.z) * 1.6 * steep); // (No lamp's glint over what is written.)
  // A window's reflection along the side the light comes from.
  let uv = p.q / max(p.b, vec2f(1.0));
  return col + vec3f(key * 0.0065 * smoothstep(-0.2, 1.1, dot(uv, keyXy())));
}

/** A pod of the HUD in play: the smoked pane, held in a thin rim of the finish with one lit chamfer. */
fn shadePod(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let sd = sdShape(p.q, p.b, p.r, p.ch);
  o.glow = vec3f(0.0);
  o.shade = dropShadow(sdShape(p.q + keyXy() * (1.4 * p.scale), p.b, p.r, p.ch), p.depth * 0.8, 0.42);
  if (sd >= 0.5) { return o; }
  let g = sdGrad(p.q, p.b, p.r, p.ch);
  let rim = 1.9 * p.scale;
  let key = keyLevel(amb);
  let pane = -sd - rim;
  var col = vec3f(0.0);
  if (pane > -0.5) { col = smokedPane(p, pane, g, POD_CAP, amb); }
  if (pane < 0.5) {
    let deep = -sd / p.scale;
    // The outer half falls away to the street, the inner one to the glass.
    let n = normalize(vec3f(g * mix(1.05, -0.55, smoothstep(0.75, 1.25, deep)), 1.0));
    var frame = litDielectric(T.plate.rgb, n, 0.38, 1.0, p.px, 14.0 * p.scale, amb);
    if (T.plate.a > 0.5) {
      let at = p.px + bent(n, T.optics.x, 14.0) * p.scale;
      let through = frostAt(at, 1.0) * exp(-T.sigma.rgb * 1.1);
      frame = under(through * F.exposure, 0.55) * (0.62 / max(F.exposure, 1e-3)) + frame * 0.5;
    }
    // A polished chamfer shows its line all the way round, brighter toward the light.
    let line = 1.0 - smoothstep(0.25, 1.05, abs(deep - 0.55));
    frame += vec3f(key * line * (0.045 + 0.17 * pow(max(dot(n, keyN()), 0.0), 10.0)));
    col = mix(col, frame, clamp(0.5 - pane, 0.0, 1.0));
  }
  o.col = col;
  o.cov = coverage(sd);
  return o;
}

fn shadePanel(p: Prim, amb: vec3f) -> Shaded {
  if ((p.flags & RACK) != 0u) { return shadeRackPlate(p, amb); }
  if (!BAKE && (p.flags & (GLASS | RINGED)) == GLASS) { return shadePod(p, amb); }
  var o: Shaded;
  // A spun ring with a curved section. The dial face and its moving
  // needle stay in the DOM, visible through the centre.
  if (!BAKE && (p.flags & 32u) != 0u) {
    let outer = min(p.b.x, p.b.y);
    let r = length(p.q);
    let halfBand = max(1.0, outer * 0.04);
    let d = r - (outer - halfBand);
    let u = clamp(d / halfBand, -0.99, 0.99);
    let normal = vec3f(p.q * u / max(r, 0.001), sqrt(1.0 - u * u));
    // A narrow polished lip, satin centre, and dark retaining ring.
    let alloy = select(T.metal.rgb, vec3f(0.58, 0.6, 0.62), T.cheek.r > T.cheek.g * 1.5);
    let sweep = 0.53 - 0.27 * p.q.y / outer - 0.16 * p.q.x / outer;
    let gloss = 0.12 + 0.18 * sweep + 0.45 * exp(-pow(abs(u - 0.64) * 8.0, 2.0));
    let metal = litMetal(alloy, normal, T.metal.a, 1.0, p.px, outer * 0.5, amb, gloss)
      * sweep * (1.0 - 0.86 * smoothstep(0.68, 1.0, abs(u)));
    let sdRing = abs(d) - halfBand;
    if ((p.flags & GLASS) == 0u) { return Shaded(metal, coverage(sdRing), vec3f(0.0), dropShadow(sdRing, halfBand, 0.45)); }
    // Glazed: the dial's face is a pane of the same smoked glass.
    let pane = outer - 2.0 * halfBand - r;
    var face = vec3f(0.0);
    if (pane > -1.0) { face = smokedPane(p, pane, p.q / max(r, 0.001), DIAL_CAP, amb); }
    return Shaded(mix(face, metal, coverage(sdRing)), coverage(r - outer), vec3f(0.0), dropShadow(length(p.q + keyXy() * (2.0 * p.scale)) - outer, 3.0 * p.scale, 0.45));
  }
  let wings = (p.flags & 4096u) != 0u;
  var sd = sdShape(p.q, p.b, p.r, p.ch);
  if (wings) { sd = wingedPanel(p.q, p.b, p.r); }
  if (sd >= 0.5) {
    let shadowQ = p.q - vec2f(0.0, p.depth * 0.5);
    var shadow = sdShape(shadowQ, p.b, p.r, p.ch);
    if (wings) { shadow = wingedPanel(shadowQ, p.b, p.r); }
    return Shaded(vec3f(0.0), 0.0, vec3f(0.0), dropShadow(shadow, p.depth, 0.45));
  }
  let bw = max(p.depth * 0.6, 2.0 * p.scale);
  var n = vec3f(0.0, 0.0, 1.0);
  if (sd > -bw) {
    var normal = sdGrad(p.q, p.b, p.r, p.ch);
    if (wings) {
      normal = vec2f(wingedPanel(p.q + vec2f(1.0, 0.0), p.b, p.r),
        wingedPanel(p.q + vec2f(0.0, 1.0), p.b, p.r)) - vec2f(sd);
    }
    n = bevelNormal(normal, sd, bw, 2.6);
  }
  opticalOffset = -n.xy * (0.32 - 0.18 * T.optics.y);
  let reach = p.depth + 18.0 * p.scale;
  let rails = (p.flags & 128u) != 0u && min(p.b.x, p.b.y) > 135.0 * p.scale;
  let sideDist = (p.b.x - abs(p.q.x)) / p.scale;
  let railWidth = select(0.0, min(28.0, p.b.x / p.scale * 0.11), rails);
  let wallW = max(p.depth * 1.8, 6.0 * p.scale);
  let wall = 1.0 - smoothstep(0.0, wallW, -sd);
  var col = vec3f(0.0);
  if (TRANSLUCENT && T.plate.a > 0.5) {
    // Brass standoffs at the four corners, encased: the resin there is a boss twice as thick.
    let inset = select(max(p.r, p.ch * 0.7) + 9.0 * p.scale, 14.5 * p.scale, rails);
    let mounts = p.b - vec2f(inset + railWidth * p.scale, inset);
    var cq = abs(p.q) - mounts;
    // Top corner inserts are tucked inboard of the cheek.
    if (rails) { cq.x -= 3.0 * p.scale; }
    // Long housings also have a centre support on each uninterrupted run.
    if (mounts.x > 200.0 * p.scale && abs(p.q.x) < mounts.x * 0.5) { cq.x = p.q.x; cq.y += select(0.0, 22.0 * p.scale, rails); }
    if (mounts.y > 170.0 * p.scale && abs(p.q.y) < mounts.y * 0.5 && abs(p.q.x) > mounts.x * 0.5) {
      cq.y = p.q.y;
      if (rails) {
        cq.x = (railWidth * 0.63 - sideDist) * p.scale;
        cq.y += 2.0 * p.scale;
      }
    }
    if (rails && p.q.y < 0.0 && p.q.x > 0.4 * p.b.x && p.q.x < 0.7 * p.b.x) {
      cq = p.q - vec2f(0.53 * p.b.x, -p.b.y + 27.0 * p.scale);
    }
    // Offset the foot of the centre brace to clear the edge connector.
    if (rails && p.q.y > 0.5 * p.b.y && abs(p.q.x) < mounts.x * 0.5) {
      cq = p.q - vec2f(-0.25 * p.b.x, p.b.y - 19.0 * p.scale);
    }
    let cqLen = length(cq);
    let cqDist = cqLen / p.scale;
    let boss = select(1.0 - smoothstep(4.5 * p.scale, 7.5 * p.scale, cqLen), 0.0, (p.flags & 2048u) != 0u);
    let post = boss * (1.0 - smoothstep(2.4 * p.scale, 3.2 * p.scale, cqLen));
    let thick = mix(T.optics.z, T.optics.w, wall) + boss * T.optics.w;
    // The board blocks the direct view through the flat back. Only the
    // exposed perimeter needs wavelength-dependent sharp scene samples.
    var gl = Glass(vec3f(0.0), VIEW_IN);
    if (wall > 0.0) { gl = glass(p.px, n, T.optics.x, thick, p.depth, T.optics.y, T.sigma.rgb); }
    // The back of the housing is frosted. The clear lip still bends sharp scene
    // highlights. Limit the diffuse transmission behind the board and legends.
    var through = vec3f(0.0);
    if (!BAKE) {
      let blurred = pyrAt(p.px + gl.tdir.xy * p.depth, 2.7) * exp(-T.sigma.rgb * thick);
      let diffuse = mix(blurred, gl.col, 0.13 * wall);
      let smoked = diffuse * 0.21 / (1.0 + 2.4 * hwLuma(diffuse) * F.exposure);
      through = mix(smoked, gl.col * 0.53, wall);
    }
    opticalOffset = gl.tdir.xy * thick;
    transmissionWeight = mix(0.32, 0.87, wall) * (1.0 - post);
    // The PCB lies behind the outer surface: seen at a refracted parallax, lit by what comes through.
    let par = gl.tdir.xy / max(-gl.tdir.z, 0.3) * p.depth * 0.5;
    var board: vec4f;
    if (rails && p.b.x > ${BOARD_ASPECT} * p.b.y && F.caseHeight > 0.0) {
      let uv = (p.q + par + p.b) / (2.0 * p.b);
      let boardLod = select(0.0, 1.0, p.b.x <= 700.0);
      let parts = textureSampleLevel(boardMap, lin, uv, boardLod);
      let mat = parts.rgb / max(parts.a, 0.001);
      let copper = T.trace.rgb * vec3f(0.76, 1.30, 1.56);
      board = vec4f(vec3f(0.004, 0.009, 0.011) + copper * mat.r +
        vec3f(0.86, 0.90, 0.82) * mat.g + T.plate.rgb * 1.65 * mat.b, parts.a);
    } else {
      board = pcb(p.q + par, p.b, p.scale);
    }
    let lightIn = hwLuma(through) * 0.8 + hwLuma(amb) * 0.45 + keyLevel(amb) * 0.26
      + select(0.0, 0.072 / max(F.exposure, 1e-3), rails);
    // The solder mask and components occlude the street and a portion of
    // the diffuse backing. Keep the outer return above both layers.
    let cover = board.a * T.sigma.a * select(0.52, 0.92, rails) * (1.0 - wall);
    // Over a dark backdrop the resin still glows its own colour with the studio light it scatters back (deeper where
    // the wall is thick); over a bright one the light through it is the brighter and wins.
    let body = mix(T.plate.rgb, T.cheek.rgb, wall * 0.55) * (amb * 0.55 + vec3f(keyLight(n, amb))) * RESIN_SCATTER;
    let sunlight = smoothstep(STUDIO_AMB, 0.34, hwLuma(amb) * F.exposure);
    // The dark solder mask sits below the clear moulding. The thick,
    // polished wall returns a second highlight along its inner lip.
    let mask = smoothstep(0.0, 0.66, wall);
    let lip = 1.0 - smoothstep(0.0, 1.35, abs((-sd - wallW * 0.77) / p.scale));
    transmissionWeight *= 1.0 - cover;
    through = mix(through, board.rgb * lightIn * (1.0 - wall * 0.5), cover);
    let occlusion = select(0.0, 0.64 * cover, rails);
    through += body * mix(1.0, 0.14, sunlight) * (1.0 - post) * (1.0 - occlusion);
    through += body * (0.95 * mask + 0.62 * lip) * (1.0 - post);
    // The inner moulding is a clear return, with a seam at the plate
    // joint and a rounded second shoulder behind the removable side rail.
    if (rails) {
      let edge = (p.b.y - abs(p.q.y)) / p.scale;
      let lift = clamp(0.5 - p.q.y / (2.0 * p.b.y), 0.0, 1.0);
      let reflection = clamp(0.47 - p.q.x / (2.0 * p.b.x) - p.q.y / (2.0 * p.b.y), 0.0, 1.0);
      let glaze = vec3f(0.022, 0.044, 0.043) * keyLevel(amb);
      if (sideDist >= railWidth + 38.0 && edge >= 85.0) {
        // Interior fast path: all perimeter rail/flange/rib/boss/pin terms vanish identically here.
        through += vec3f(0.025, 0.046, 0.047) * lift * lift * (1.25 - 0.25 * p.q.x / p.b.x) / max(F.exposure, 1e-3);
        through *= 0.36 + 0.10 * sunlight;
        through += glaze * (1.17 * reflection * reflection);
        through *= 1.0 - 0.16 * smoothstep(0.1, 0.9, p.q.y / p.b.y);
        through += T.plate.rgb * (0.008 + 0.056 * lift * lift) / max(F.exposure, 1e-3);
        through *= 1.0 + (hash21(floor(p.q)) - 0.5) * 0.09;
      } else {
      // Light travels further along the top flange. Moulded ribs break
      // up the return at each joint, with the brass boss at the middle.
      let top = (p.b.y + p.q.y) / p.scale;
      let inSide = sideDist < railWidth + 38.0;
      let inTop = top < 85.0;
      var seam = 38.0;
      var bevel = 0.0;
      var inside = 0.0;
      var flank = 0.0;
      if (inSide) {
        seam = abs(sideDist - railWidth);
        bevel = 1.0 - smoothstep(0.0, 4.5, seam);
        inside = 1.0 - smoothstep(railWidth, railWidth + 15.0, sideDist);
        flank = 1.0 - smoothstep(railWidth, railWidth + 36.0, sideDist);
      }
      let arch = select(0.0, 1.0 - smoothstep(1.5, 8.0, abs(edge - 16.0)), edge < 24.0);
      through += body * (inside * (0.42 + 0.92 * lift) + arch * lift + bevel * 0.46);
      if (inSide) {
        through *= 0.47 + 0.53 * smoothstep(0.4, 2.0, seam);
      }
      var rib = 0.0;
      var shoulder = 0.0;
      var underLip = 0.0;
      var broad = 0.0;
      var roll = 0.0;
      if (inTop) {
        // Seven supports under the continuous rolled edge. The second
        // brace on the right is offset. Space the supports with the case,
        // but keep the thickness of each rib constant as the case widens.
        let u = abs(p.q.x) / p.b.x;
        let bracket = select(0.527, 0.552, p.q.x > 0.0);
        let station = select(select(0.0, 0.32, u > 0.16),
          select(bracket, 0.889, u > (bracket + 0.889) * 0.5), u > (0.32 + bracket) * 0.5);
        rib = (u - station) * p.b.x / p.scale;
        let deepPost = select(0.0, 1.0 - smoothstep(2.0, 5.0, abs(rib)), station <= 0.32);
        shoulder = 1.0 - smoothstep(13.0 + 11.0 * deepPost, 18.0 + 14.0 * deepPost, top);
        underLip = smoothstep(5.5, 8.5, top);
        broad = 1.0 - smoothstep(0.0, 84.0, top);
        roll = 1.0 - smoothstep(0.1, 1.8, abs(top - 8.5));
      }
      if (shoulder > 0.0 || inside > 0.0) {
        let side = p.q.y / p.b.y * 1.66;
        let joint = select(rib, (side - round(side)) * p.b.y / (1.66 * p.scale), inside > 0.0);
        let cut = 1.0 - smoothstep(1.2, 4.2, abs(joint));
        let ridge = 1.0 - smoothstep(0.0, 2.2, abs(joint + 3.6));
        let profile = max(shoulder * underLip, inside);
        through *= 1.0 - cut * profile * 0.28;
        through += body * profile * (0.58 * ridge + 1.25 * shoulder * (1.0 - cut * 0.5)) * (1.0 - boss);
      }
      through += body * (0.34 * broad + 0.47 * flank) * (1.0 - boss);
      through += vec3f(0.025, 0.046, 0.047) * lift * lift * (1.25 - 0.25 * p.q.x / p.b.x) / max(F.exposure, 1e-3);
      // A second layer of smoke over the board. The moulded return is
      // clear at its joint so the line of reflected sky stays visible.
      through *= mix(0.36 + 0.10 * sunlight, 0.64, inside) + 0.24 * bevel + 0.42 * roll;
      // Long soft reflection on the cover, with a second return from the
      // inner face. The two surfaces meet at a narrow dark gasket.
      var sideGlaze = 0.0;
      var seal = 0.0;
      var inner = 0.0;
      if (inSide) {
        let line = 1.0 - smoothstep(0.0, 1.85, abs(sideDist - 14.5));
        let flange = 1.0 - smoothstep(0.25, 1.75, abs(seam - 2.4));
        seal = 1.0 - smoothstep(0.0, 1.35, abs(sideDist - 1.9));
        let outerRim = 1.0 - smoothstep(0.0, 2.2, abs(sideDist - 4.4));
        sideGlaze = inside * (0.80 + 1.45 * line + 1.40 * outerRim) + 2.35 * flange;
        inner = 1.0 - smoothstep(0.4, 5.2, abs(sideDist - railWidth * 0.76));
      }
      through += glaze * (0.78 * reflection * reflection + 4.0 * roll + sideGlaze);
      // The outer side wall has a long light path below the top flange.
      // It darkens towards the foot, leaving a clear lip on the inside.
      if (inSide) {
        through *= (1.0 - 0.24 * seal) * (1.0 - inside * (0.14 + 0.28 * (1.0 - lift)));
      }
      if (inTop) {
        through *= 1.0 - 0.20 * shoulder * (1.0 - inside);
        // The rolled lip meets an undercut at the front of the lid.
        let undercut = 1.0 - smoothstep(1.6, 5.8, abs(top - 3.0));
        through *= 1.0 - 0.36 * undercut;
        through += glaze * 4.2 * roll * (0.45 + 0.55 * reflection);
      }
      through += glaze * 0.39 * reflection * reflection * (1.0 - shoulder);
      // The inner shelf below the lid sits in the shadow of its flange.
      if (inTop && top > 24.0) {
        let shelf = smoothstep(24.0, 38.0, top) * (1.0 - smoothstep(62.0, 85.0, top));
        through *= 1.0 - 0.22 * shelf * (1.0 - flank) * (1.0 - cover);
      }
      through *= 1.0 - 0.16 * smoothstep(0.1, 0.9, p.q.y / p.b.y) * (1.0 - flank);
      // Subsurface scatter is strongest over the clear top rail. The
      // solder mask is visible through the centre, even over a dark road.
      through += T.plate.rgb * (0.008 + 0.056 * lift * lift + 0.24 * broad * smoothstep(20.0, 0.0, top)) / max(F.exposure, 1e-3);
      // Thicker, darker resin at the outside of the rail, a brighter
      // shoulder at the inner edge, and a separate lens around each boss.
      let barrel = select(0.0, 1.0 - smoothstep(0.0, 8.0, abs(cqDist - 8.5)), cqDist < 16.5);
      if (inSide) {
        through *= 1.0 - 0.34 * (1.0 - smoothstep(3.5, 11.5, sideDist));
      }
      through += body * (0.56 * inner + 0.52 * barrel);
      if (cqDist < 14.5) {
        through *= 1.0 - 0.24 * (1.0 - smoothstep(0.0, 3.5, abs(cqDist - 11.0)));
      }
      through *= 1.0 + (hash21(floor(p.q)) - 0.5) * 0.09;
      let edgeY = edge - select(44.0, 40.0, p.q.y < 0.0);
      if (inSide && abs(edgeY) < 12.0) {
        let socket = vec2f((sideDist - railWidth * 0.54) * 0.42, edgeY);
        let brace = 1.0 - smoothstep(4.0, 11.0, length(socket));
        through *= 1.0 - 0.50 * brace;
      }
      // Cross-pins sit in sockets in the clear side cheeks. The shank
      // is visible from both sides of the central screw mount.
      if (inSide) {
        let t = p.q.y / p.b.y;
        let pinY = min(abs(t + 0.05), min(abs(t + 0.6), min(abs(t - 0.31), abs(t - 0.46)))) * p.b.y / p.scale;
        let dx = sideDist - railWidth;
        let housing = length(vec2f(dx * 0.51, pinY));
        let pocket = 1.0 - smoothstep(3.0, 11.0, housing);
        let stud = (1.0 - smoothstep(2.0, 5.0, pinY)) * (1.0 - smoothstep(6.0, 19.0, abs(dx - 7.0)));
        through *= 1.0 - 0.57 * pocket;
        through += body * (0.45 * stud + 0.19 * smoothstep(8.0, 16.0, dx) * (1.0 - smoothstep(17.0, 36.0, dx)));
      }
      // Fresnel return from the inside of the bottom and side flanges.
      var sideReturn = 0.0;
      if (inSide) {
        let vertical = 1.0 - smoothstep(0.0, 1.7, abs(sideDist - railWidth));
        let innerSeamGlow = 1.0 - smoothstep(0.0, 2.2, abs(sideDist - (railWidth - 3.0)));
        sideReturn = vertical * 0.92 + innerSeamGlow * 0.38 + inside * 0.32;
      }
      let rimEnd = select(0.0, 1.0 - smoothstep(1.0, 6.0, abs(edge - 11.0)), edge < 18.0);
      through += T.plate.rgb * (sideReturn + rimEnd * 0.08) * (0.45 + 0.55 * (1.0 - lift));
      // Clear moulding turns under the plate and terminates at the
      // end cap. A stepped recess around the pin catches the sky.
      let terrace = select(1.0, mix(1.0, smoothstep(1.3, 4.4, abs(rib)), underLip), inTop);
      if (edge < 32.0) {
        let transmission = (1.0 - inside) * (1.0 - boss) / max(F.exposure, 1e-3);
        let crown = 0.56 + 0.84 * smoothstep(4.5, 11.5, top);
        let tint = T.plate.rgb + vec3f(0.025, 0.036, 0.038);
        let sky = tint * (0.98 * crown + 0.74 * roll) * (0.48 + 0.52 * terrace);
        let base = (T.plate.rgb * 0.215 + vec3f(0.010)) * (0.64 + 0.36 * terrace);
        through += max(vec3f(0.0), mix(base, sky, lift) * transmission - through)
          * (1.0 - smoothstep(19.0, 32.0, edge));
        if (top < 8.0) {
          let crownLight = (1.0 - smoothstep(0.3, 3.4, abs(top - 4.2))) * (0.55 + 0.45 * reflection * reflection)
            * (1.0 + 0.55 * smoothstep(0.4, 1.0, -p.q.x / p.b.x));
          through += vec3f(0.14, 0.20, 0.19) * crownLight / max(F.exposure, 1e-3);
        }
      }
      through += vec3f(0.012, 0.019, 0.018) * broad * reflection / max(F.exposure, 1e-3);
      if (inTop) {
        through *= 1.0 - 0.18 * (1.0 - terrace) * shoulder * (1.0 - inside);
      }
      if (inSide) {
        through += T.plate.rgb * (0.14 * (0.4 + 0.6 * lift) * inside + 0.085 * inner);
      }
      if (edge < 22.0) {
        let corner = 1.0 - smoothstep(14.0, 21.0, edge);
        let slide = abs(sideDist - railWidth * 0.41);
        let cutout = max(slide - 6.5, abs(edge - 15.0) - 5.75);
        let ledge = 1.0 - smoothstep(0.0, 1.4, abs(cutout));
        through *= 1.0 - (0.40 - 0.34 * lift) * corner * (1.0 - inside);
        through += T.plate.rgb * (0.10 * ledge + 0.14 * inside * corner);
        let notch = smoothstep(8.0, 9.5, edge) * (1.0 - smoothstep(17.0, 18.0, edge));
        let recessEdge = 1.0 - smoothstep(0.5, 1.6, abs(cutout));
        through *= 1.0 - 0.24 * recessEdge * notch;
      }
      if (inSide) {
        let rebate = 1.0 - smoothstep(0.0, 1.6, abs(sideDist - railWidth - 1.8));
        through *= 1.0 - 0.42 * rebate;
      }
      if (abs(edgeY - 32.0) < 9.0 && abs(p.q.x) > 0.73 * p.b.x) {
        let connector = smoothstep(0.73, 1.0, abs(p.q.x) / p.b.x);
        let finger = smoothstep(0.28, 0.89, cos(sideDist * 1.6));
        let comb = (1.0 - smoothstep(0.0, 9.0, abs(edgeY - 32.0))) * finger;
        through += T.metal.rgb * connector * comb * 0.022;
      }
      // The brass pins enter from the outside at the ends of the rail.
      if (sideDist < railWidth + 17.0 && edge < 56.0) {
        let pin = abs(edgeY);
        let span = smoothstep(12.5, 15.0, sideDist) * (1.0 - smoothstep(railWidth, railWidth + 9.0, sideDist));
        let sleeve = 1.0 - smoothstep(2.4, 5.5, abs(sideDist - 21.0));
        let brass = T.metal.rgb * keyLevel(amb) * (0.11 + 0.25 * exp(-pin * pin * 0.28)) * (0.69 + 0.74 * sleeve)
          + (T.plate.rgb + vec3f(0.057)) * (0.28 + lift * 0.75) / max(F.exposure, 1e-3);
        through = mix(through, brass, (1.0 - smoothstep(2.5, 6.0, pin)) * span * (1.0 - 0.31 * lift));
        let bed = 1.0 - smoothstep(0.0, 1.48, abs(pin - 7.0));
        through *= 1.0 - 0.58 * bed * span;
        let collar = 1.0 - smoothstep(0.0, 1.3, abs(sideDist - railWidth * 0.62));
        through += glaze * (0.74 * bed + 1.8 * collar) * span * (1.0 - smoothstep(8.0, 11.0, pin));
      }
      }
    }
    // The brass inserts sit recessed inside molded acrylic bosses; panel screws sit
    // slightly deeper behind the translucent cover than exposed rail screws.
    through += illumination(p.px) * 0.22 * (1.0 - 0.78 * wall) * (1.0 - boss);
    if (boss > 0.0) {
      let recess = select(0.76, select(0.62, 0.80, abs(p.q.x) < mounts.x * 0.5 && p.q.y < 0.0), rails);
      through = mix(through, fastener(through, cq / (p.scale * select(1.0, 0.88, rails)), p, amb), recess);
    }
    // Light pipes along the inside edge. Their source tracks the build's
    // brightness and mode, including complete extinction when switched off.
    if (T.led.a > 0.5) {
      let extent = max(p.b / p.scale, vec2f(1.0));
      let sizeGate = smoothstep(40.0, 94.0, min(extent.x, extent.y));
      if (sizeGate > 0.0) {
        let rim = max(0.0, -sd / p.scale);
        let pipe = exp(-abs(rim - 6.0) * 0.45) + 0.18 * exp(-rim * 0.046);
        let taper = max(0.0, 1.0 - abs(p.q.x) / p.b.x);
        let lamp = ledColor(vec4f(0.0), 0u, p.px);
        let pipeDye = select(vec3f(1.0), T.plate.rgb, rails);
        through += lamp * pipeDye * pipe * taper * sizeGate * 0.038;
      }
    }
    let fr = schlick(vec3f(0.04), n.z);
    col = through * (vec3f(1.0) - fr) + envSpec(p.px, n, T.optics.y, reach, amb) * fr
      + keySpec(n, T.optics.y, vec3f(0.04)) * keyLevel(amb);
  } else {
    // Opaque: plate face, the side cheek a rim band (walnut grain, titanium, glaze), bevel catching the probes.
    let cheekW = max(railWidth * p.scale, select(0.0, max(p.depth * 1.4, 9.0 * p.scale), p.depth > p.scale));
    // Side cheeks run along the left and right edges only. Top and bottom are machined plate.
    let cheek = select(1.0 - smoothstep(cheekW - 1.0, cheekW, p.b.x - abs(p.q.x)), 0.0, (p.flags & 2048u) != 0u);
    let milling = hash21(floor(p.q)) - 0.5;
    let uv = p.q / p.b;
    let slope = dot(uv, vec2f(0.17, 0.23));
    let graphite = T.plate.b > T.plate.r && T.plate.g < 0.05;
    let base = T.plate.rgb * (1.0 - slope + milling * 0.066);
    col = litDielectric(base, n, T.optics.y, 1.0, p.px, reach, amb);
    if (graphite) {
      // A broad softbox picks out the warm brushed face. The outer
      // roll reflects a much narrower strip along the top.
      let top = (p.q.y + p.b.y) / p.scale;
      let strip = 1.0 - smoothstep(0.1, 2.85, abs(top - 4.2));
      let fall = clamp(0.5 - 0.38 * uv.x - 0.36 * uv.y, 0.0, 1.0);
      // Exposed flush plates receive cool skylight along the lower
      // edge. Recessed plates stay in the shadow of their side cheeks.
      let flush = (p.flags & 2048u) != 0u && p.depth <= 3.1 * p.scale;
      let sky = select(vec3f(0.0), vec3f(0.006, 0.0074, 0.0082) * (1.0 - 0.8 * fall), flush);
      col *= select(vec3f(1.06, 1.025, 0.96), vec3f(0.98, 1.0, 1.0), flush) * (1.0 - 0.20 * (1.0 - fall));
      col += sky / max(F.exposure, 1e-3);
      col += vec3f(0.0006 + select(0.0, 0.005, rails) + 0.006 * fall + select(0.012, 0.052, rails || p.depth > 4.0 * p.scale) * strip * fall) / max(F.exposure, 1e-3);
    }
    if (cheek > 0.0) {
      let u = sideDist / max(cheekW / p.scale, 1.0);
      let edge = min(u, 1.0 - u);
      let railN = normalize(vec3f(sign(p.q.x) * (0.5 - u) * 1.6, n.y, 1.0));
      // Long fibres follow the cut. Shorter pores drift with the grain
      // instead of repeating in rectangular blocks along both cheeks.
      let xy = p.q / p.scale;
      let cut = xy.x + 1.25 * sin(xy.y * 0.04 + xy.x * 0.17) + 2.1 * sin(xy.y * 0.023);
      let pore = hash21(floor(vec2f(2.0 * cut, xy.y * 0.21)));
      let fibre = 0.79 + 0.12 * sin(cut * 2.0) + 0.27 * (pore - 0.5) + 0.09 * milling;
      let wood = T.cheek.r > T.cheek.g * 1.5;
      let knot = sin(0.156 * cut + 1.07 * sin(xy.y * 0.037));
      let stain = select(1.0, fibre * (1.62 - uv.y * 0.28 + 0.18 * knot), wood);
      let finish = litDielectric(T.cheek.rgb * stain, railN, 0.43, 1.0, p.px, reach, amb);
      let roll = smoothstep(0.0, 0.18, edge);
      let end = (p.b.y - abs(p.q.y)) / p.scale;
      let spec = exp(-abs(end - 7.0) * 0.37) * max(-uv.y, 0.0);
      let rail = finish * (0.13 + 0.99 * roll) + vec3f(spec * 0.23 * roll);
      col = mix(col, rail, cheek);
    }
    // Glaze: a clear coat over the ceramic.
    if (T.capSigma.a > 0.0) {
      col += envSpec(p.px, n, 0.05, reach, amb) * schlick(vec3f(0.04), n.z) * T.capSigma.a;
    }
  }
  if ((p.flags & 64u) != 0u) {
    let cq = (abs(p.q) - p.b) / p.scale + vec2f(10.0);
    if (max(abs(cq.x), abs(cq.y)) < 7.0) { col = fastener(col, cq, p, amb); }
  }
  o.col = col;
  o.cov = coverage(sd);
  o.glow = vec3f(0.0);
  if (sd > -0.5) {
    let shadowQ = p.q - vec2f(0.0, p.depth * 0.5);
    var shadow = sdShape(shadowQ, p.b, p.r, p.ch);
    if (wings) { shadow = wingedPanel(shadowQ, p.b, p.r); }
    o.shade = dropShadow(shadow, p.depth, 0.45);
  } else {
    o.shade = 0.0;
  }
  return o;
}
`
