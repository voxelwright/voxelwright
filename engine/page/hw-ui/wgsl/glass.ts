export const GLASS_WGSL = /* wgsl */ `
// ---------- glass ----------

struct Glass { col: vec3f, tdir: vec3f };

/**
 * Light through a slab of resin whose surface normal is n: Snell refraction offsets the scene lookup by the slab's
 * thickness, with R and B split by IOR only in proportion to how steep the surface is; frost blends in the pyramid;
 * radiance above the display's white scatters into the slab; Beer-Lambert absorbs by thickness.
 */
fn glass(px: vec2f, n: vec3f, ior: f32, thick: f32, depthPx: f32, rough: f32, sigma: vec3f) -> Glass {
  var g: Glass;
  let t = refract(VIEW_IN, n, 1.0 / ior);
  g.tdir = t;
  if (BAKE) {
    g.col = vec3f(0.0);
    return g;
  }
  let steep = clamp(1.0 - n.z, 0.0, 1.0);
  let reach = depthPx * 3.0 * thick;
  let off = t.xy / max(-t.z, 0.3) * reach;
  let spread = 0.018 * clamp(steep * 6.0, 0.0, 1.0);
  // The three wavelengths coincide at normal incidence across the flat
  // centre of a panel. Only a sloped shoulder needs the two extra taps.
  var sharp = sceneAt(px + off);
  // On the shallow dish the wavelength separation is subpixel.
  if (steep > 0.001) {
    let tr = refract(VIEW_IN, n, 1.0 / (ior - spread));
    let tb = refract(VIEW_IN, n, 1.0 / (ior + spread));
    sharp.r = sceneAt(px + tr.xy / max(-tr.z, 0.3) * reach).r;
    sharp.b = sceneAt(px + tb.xy / max(-tb.z, 0.3) * reach).b;
  }
  let frost = pyrAt(px + off, 0.5 + rough * 3.0);
  var through = mix(sharp, frost, clamp(rough * 1.6, 0.0, 1.0));
  // Emissives brighter than the display's white bloom inside the resin; dim areas stay quiet.
  let wide = pyrAt(px + off, 2.5);
  through += max(wide * F.exposure - vec3f(1.0), vec3f(0.0)) / max(F.exposure, 1e-3) * 0.35;
  g.col = through * exp(-sigma * thick);
  return g;
}

/**
 * The octagonal thumb key (.vx-craft-octagon): a chamfered bezel, the lamp set in it as a ring, and a pane of dark
 * glass inside, lit from its edge when the ring is on. The game's own lenses stay plain glass (shadeTouchGlass).
 */
fn shadeTouchKey(p: Prim, amb: vec3f) -> Shaded {
  var o: Shaded;
  let short = min(p.b.x, p.b.y);
  // Its rings keep their shares of the key: 62 px on a phone, 28 at its smallest.
  let k = p.scale * clamp(short / (31.0 * p.scale), 0.55, 1.5);
  let sd = sdShape(p.q, p.b, 0.0, p.ch);
  let g = sdGrad(p.q, p.b, 0.0, p.ch);
  let key = keyLevel(amb);
  let white = 1.0 / max(F.exposure, 1e-3);
  let power = clamp(p.led, 0.0, 1.0);
  let hue = fullHue(select(T.lens.rgb, p.color.rgb, p.color.a > 0.5));
  let deep = -sd / k;

  // The bezel falls away to the plate; its faces toward the light are the bright ones.
  let toLight = max(dot(normalize(vec3f(g, 0.8)), keyN()), 0.0);
  let edge = 1.0 - smoothstep(0.0, 0.9, abs(deep - 0.55));
  let bezel = (mix(T.plate.rgb, T.cap.rgb, 0.5) * (0.10 + 0.42 * toLight) + vec3f(0.004 + 0.10 * edge * toLight)) * key
    + hue * (power * 0.16 * white) * smoothstep(0.6, 2.2, deep);

  // The lamp: a groove 2.2 px wide with the same lens as every other.
  let across = clamp(1.0 - abs(deep - 3.3) / 1.1, 0.0, 1.0);
  let ringN = normalize(vec3f(g * (sign(3.3 - deep) * (1.0 - across) * 0.85), 1.0));
  let ring = lampLens(hue, hue, power, across, ringN, amb);

  // The pane: the finish's cap colour in glass, a window of sky on its upper left, the ring's light in its edge.
  let pane = deep - 5.0 - 0.7 * p.press;
  let uv = p.q / max(p.b, vec2f(1.0));
  let sky = smoothstep(0.55, -0.95, uv.y + 0.35 * uv.x);
  let cut = 1.0 - smoothstep(0.0, 0.9, abs(pane - 0.5));
  let glassCol = T.cap.rgb * mix(1.0, 0.22, T.cap.a) * ((0.62 + 0.40 * sky) * (1.0 - 0.18 * p.press) * key)
    + vec3f((0.012 * sky + 0.10 * cut * toLight) * key)
    + hue * (white * power * (0.012 + 0.17 * exp(-max(pane, 0.0) / 4.2)));

  let seam = T.cap.rgb * 0.03 * key + hue * (power * 0.10 * white);
  let aa = 1.0 / k;
  var col = mix(bezel, seam, smoothstep(2.0 - aa * 0.5, 2.0 + aa * 0.5, deep));
  col = mix(col, ring, clamp((1.1 - abs(deep - 3.3)) * k + 0.5, 0.0, 1.0));
  col = mix(col, glassCol, clamp(pane * k + 0.5, 0.0, 1.0));
  o.col = col;
  o.cov = coverage(sd);
  o.shade = dropShadow(sd, p.depth, 0.16);
  o.glow = vec3f(0.0);
  spillOnPlate(&o, hue, power, lampSpill(sd, p.scale) * 0.9);
  let present = select(1.0, 0.45, (p.flags & DISABLED) != 0u);
  o.cov *= present;
  o.shade *= present;
  return o;
}

/** Touch glass: the kit's lamp-ringed thumb key, or the game's plain lens over the street. */
fn shadeTouch(p: Prim, amb: vec3f) -> Shaded {
  var s: Shaded;
  if ((p.flags & RINGED) != 0u) { s = shadeTouchKey(p, amb); } else { s = shadeTouchGlass(p, amb); }
  return s;
}

/** The encased PCB: copper traces on a grid and pads, in the slab's own coordinates; returns rgb and cover. */
fn pcb(q: vec2f, b: vec2f, scale: f32) -> vec4f {
  // The copper fan runs to a row of vias at either end. Package centres
  // are independent of the nearest trace, keeping ICs and pins continuous.
  let xy = (q + b) / scale;
  // Fan out from a connector to staggered plated vias. Bend each
  // successive track one pitch later to maintain spacing on diagonals.
  // Leave the bezel free for the connectors. The wide case fans
  // out between the rows of controls, clear of the display window.
  let rack = min(b.x, b.y) > 200.0 * scale;
  let run = xy.y + select(31.0, -38.0, rack);
  let bank = floor(run / 143.0);
  let localY = run - bank * 143.0;
  let x = select(xy.x, (b.x - q.x) / scale, fract(bank * 0.618) > 0.68);
  let span = b.x / scale;
  let u = x - (0.67 + 0.48 * fract(bank * 0.618)) * span;
  let turn = (0.32 + 0.26 * fract(0.37 * bank + 0.61)) * span;
  let track = u + (localY - 43.0) * 0.26;
  let end = turn + 56.0 + 0.27 * span;
  let bend = clamp(track, 0.0, 33.0) - clamp(track - turn, 0.0, 32.0)
    - clamp(track - end + 28.0, 0.0, 18.0);
  let lane = localY - 43.0 - bend;
  let offset = clamp(round(lane / 5.5), 0.0, 5.0) * 5.5;
  let dy = lane - offset;
  let via = end + offset * 0.95;
  let hole = length(vec2f(track - via, dy));
  let pad = 1.0 - smoothstep(0.55, 1.95, abs(hole - 2.25));
  let line = (1.0 - smoothstep(0.15, 1.65, abs(dy))) * step(track, via - 2.0) * smoothstep(-170.0, -20.0, u);
  // Allow a full row above the traces for the larger connector packages.
  let header = rack && xy.y < 82.0;
  let packageRow = select(bank, -1.0, header);
  let packageX = (x + packageRow * 113.0) / 173.0;
  let pitch = fract(floor(packageX) * 0.618 + packageRow * 0.35);
  let row = select(localY - 25.0 - pitch * 83.0, xy.y - 39.0 - pitch * 19.0, header);
  // Smaller packages and passives alternate with the wide pin headers.
  let packageScale = select(1.0, mix(1.65, 0.61, smoothstep(0.24, 0.78, abs(pitch - 0.56) * 3.0)), header);
  let local = vec2f((fract(packageX) - 0.5) * 173.0, row) * packageScale;
  let chip = 1.0 - smoothstep(-2.0, 4.0, sdShape(local, vec2f(10.0 + 14.0 * pitch, 8.0), 2.0, 0.0));
  let pin = (1.0 - smoothstep(1.3, 3.8, abs(abs(local.y) - 11.5))) *
    (1.0 - smoothstep(8.0, 12.0, abs(local.x) - 16.0 * pitch)) * (0.69 + 0.31 * cos(local.x * 1.18));
  let solder = (1.0 - smoothstep(1.0, 7.5, length(local - vec2f(34.0, -6.0)))) * smoothstep(0.35, 0.72, pitch);
  let metal = mix(T.trace.rgb * vec3f(0.83, 1.24, 1.38), vec3f(0.96, 0.72, 0.32), pin);
  // Packages sit at mixed depths behind the frosted shell.
  let body = mix(vec3f(0.007, 0.012, 0.016), T.plate.rgb * 2.35, pitch * pitch);
  // The top bus terminates in a bank of pins beside the legend.
  // Tracks soften behind the moulding as they approach its side walls.
  let clearance = select(1.0, smoothstep(0.79, 1.03, x / span), rack && bank == 0.0);
  let foot = smoothstep(35.0, 76.0, (b.y - q.y) / scale);
  let copper = max(line * 0.36, pad * 0.56) * clearance * select(1.0, 0.0, rack && bank < 0.0) * (0.28 + 0.72 * foot);
  return vec4f(mix(metal, body, chip), max(max(copper, solder), max(chip * 0.92, pin * 0.93)));
}
`
