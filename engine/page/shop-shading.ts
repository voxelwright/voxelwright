import { STREET_TRIM } from './street-trim.ts'
import { SURFACE_WETNESS_WGSL } from './material/wetness.ts'
import { SURFACE_CLASSES } from './material/surface-class.ts'

const { canvas: CANVAS, painted: PAINTED } = SURFACE_CLASSES

/** Roughness-attenuated grazing sheen scale for wet storefront trim/plinths (irradiance -> specular lobe, #2648). */
export const SHOP_SHEEN_SCALE = 0.35

/**
 * Rain on an awning or a shopfront (#2648). `shopRain` is the rain falling, set by the street's pass (0 where a pass has
 * no weather); `shopFilm` is what it leaves on the face for that pass to shine: x water film, y roughness, z F0.
 */
export const SHOP_RAIN_WGSL = /* wgsl */ `
var<private> shopRain: f32 = 0.0;
var<private> shopFilm: vec3f = vec3f(0.0, 1.0, 0.04);
// Rain falls on what looks up (n.y > 0.1), sheets off the lip onto the valance and cheeks, and spatters joinery near the
// ground. An underside stays dry. height is cells over the pavement.
fn shopRainCover(rain: f32, ny: f32, awning: bool, height: f32) -> f32 {
  let upright = fn_wall_rain_cover(rain, height, select(0.0, 0.8, awning), 1.0);
  return mix(upright, clamp(rain, 0.0, 1.0), smoothstep(0.1, 0.3, ny)) * (1.0 - smoothstep(0.1, 0.3, -ny));
}
fn shopWetPaint(dry: vec3f, porosity: f32, cover: f32) -> vec3f {
  return fn_wet_albedo(dry, porosity, fn_wet_damp(cover), 0.0, fn_wet_film(cover));
}
fn shopWetFilm(rough: f32, cover: f32) -> vec3f {
  let film = fn_wet_film(cover);
  return vec3f(film, fn_wet_roughness(rough, fn_wet_damp(cover), film, 0.0, 0.0), fn_wet_f0(0.04, film, 0.0));
}
// The sky and lamps a wet face gives back to an eye along rd. Uses Lagarde rough-Fresnel + smoothness^2 so
// rough wet stone/concrete keeps its grounded splash darkening at grazing street angles (#2648).
fn shopSheen(sky: vec3f, ndv: f32, film: vec3f) -> vec3f {
  let om = 1.0 - clamp(ndv, 0.0, 1.0);
  let gloss = 1.0 - clamp(film.y, 0.0, 1.0);
  let fresnel = film.z + max(gloss - film.z, 0.0) * om * om * om * om * om;
  return sky * (film.x * fresnel * gloss * gloss * ${SHOP_SHEEN_SCALE.toFixed(2)});
}
`
// Style C joinery. The local ray in the glass crosses the display, counter
// and room at different depths so each moves correctly as the viewer passes.
export const SHOP_SHADING = /* wgsl */ `
${SURFACE_WETNESS_WGSL}
${SHOP_RAIN_WGSL}
fn shopHash(x: f32) -> f32 {
  let a = fract(x * 0.1031);
  let b = a * (a + 33.33);
  return fract(b * (b + b));
}

// Reflections and displays move independently of their glass.
var<private> rejectPaneHistory: bool = false;

// What stands on one shelf, 6 cells tall, by the shop's trade (shop-joinery.ts
// ROOM_OF). Returns the paint, or a negative red where the back wall shows.
fn shopStock(trade: u32, x: f32, fy: f32, row: f32, seed: f32) -> vec3f {
  let lamp = vec3f(1.0,0.56,0.22);
  let wide = array<f32,6>(1.9, 1.7, 2.7, 3.3, 5.2, 0.85)[trade];
  let bin = (x + 0.55 * row) / wide;
  let fx = abs(fract(bin) - 0.5);
  let pick = shopHash(floor(bin) + row * 41.0 + seed);
  let hue = shopHash(pick * 97.0 + 5.0);
  switch (trade) {
    case 2u: {
      // Tins and cartons, each with a pale label.
      if (fy > 2.6 + pick * 2.4 || fx > 0.45) { return vec3f(-1.0); }
      var tin = mix(vec3f(0.62,0.05,0.03), vec3f(0.03,0.26,0.20), step(0.35,hue));
      tin = mix(tin, vec3f(0.70,0.40,0.04), step(0.70,hue));
      return select(tin, vec3f(0.80,0.70,0.50), fy > 1.1 && fy < 2.1 && fx < 0.33) * (1.0 - 0.7 * fx);
    }
    case 3u: {
      // Loaves and buns on trays, scored across the top.
      let bun = length(vec2f(fx * wide / 1.45, (fy - 0.5) / (1.5 + pick)));
      if (bun > 1.0) { return vec3f(-1.0); }
      return mix(vec3f(0.66,0.33,0.10), vec3f(0.38,0.15,0.04), max(hue * 0.7, smoothstep(0.55,1.0,bun)))
        * select(1.0, 1.45, abs(fract(fx * 3.0) - 0.5) < 0.10 && fy > 1.2);
    }
    case 4u: {
      // One thing to a niche: a vase, a jar or a figure on a stand, in porcelain, jade or red.
      let h = fy / (3.6 + pick);
      let side = fx * wide;
      if (h > 1.0) { return vec3f(-1.0); }
      let body = select(0.35 + 1.2 * sin(clamp(h * 3.6, 0.0, 3.0)), 0.5 + 0.8 * (1.0 - h), hue > 0.72);
      if (fy < 0.6 && side < 1.5) { return vec3f(0.06,0.03,0.02); }
      if (side > body) { return vec3f(-1.0); }
      var glaze = mix(vec3f(0.62,0.68,0.72), vec3f(0.05,0.36,0.22), step(0.34,hue));
      glaze = mix(glaze, vec3f(0.60,0.05,0.03), step(0.72,hue));
      let band = hue < 0.34 && abs(fract(h * 4.0) - 0.5) < 0.16;
      return select(glaze, vec3f(0.03,0.10,0.42), band) * (1.15 - 0.5 * side);
    }
    case 5u: {
      // Books, spine out.
      if (fy > 3.6 + pick * 1.6 || fx > 0.46) { return vec3f(-1.0); }
      let cloth = array<vec3f,5>(vec3f(0.36,0.05,0.04), vec3f(0.04,0.14,0.28), vec3f(0.05,0.20,0.10),
        vec3f(0.55,0.42,0.22), vec3f(0.10,0.07,0.06))[u32(hue * 5.0)];
      return select(cloth, lamp * 0.8, abs(fy - 2.9) < 0.18);
    }
    default: {
      // Bottles with their necks and labels; small ones by a salon's mirrors.
      let top = select(3.3, 1.6, trade == 1u) + pick * select(2.1, 1.0, trade == 1u);
      if (fy > top || fx > select(0.37, 0.14, fy > top - 0.9)) { return vec3f(-1.0); }
      if (fy > 1.4 && fy < 2.6 && trade == 0u) { return lamp * (0.3 + pick) * (1.0 - fx); }
      let glass = select(mix(vec3f(0.045,0.19,0.096), vec3f(0.59,0.14,0.04), pick),
        mix(vec3f(0.70,0.62,0.55), vec3f(0.62,0.12,0.26), pick), trade == 1u);
      return glass * (1.0 - fx);
    }
  }
}

fn shopRoom(q: vec2f, ray: vec2f, w: f32, seed: f32, day: f32, trade: u32) -> vec3f {
  let night = 1.0 - day;
  let lamp = vec3f(1.0,0.56,0.22);
  let bay = floor(seed) % 4.0;
  let farX = select(-0.1, w + 0.1, ray.x > 0.0);
  let side = abs(farX - q.x) / max(0.001, abs(ray.x));
  let back = min(27.0, side);
  let hit = q + ray * back;
  // Unwrap both side walls from the point where they meet the back.
  let around = 27.0 - back;
  let x = hit.x + select(-around, around, ray.x > 0.0);
  let y = hit.y;
  let light = 0.18 + 0.95 * smoothstep(0.0, 1.0, 1.0 - abs(fract(x / 17.0) - 0.5) * 2.0);
  let wood = vec3f(0.28,0.107,0.048);
  var room = mix(vec3f(0.52,0.29,0.135), vec3f(0.16,0.32,0.29), select(0.0, 1.0, bay == 2.0));
  if (y > 29.0) { room = wood * 0.4; }
  if (y < 3.0) { room = vec3f(0.12,0.08,0.07); }
  let unit = fract((x + seed) / 19.0);
  let mx = abs(unit - 0.47) * 19.0;
  if (trade == 1u && mx < 6.4 && y > 9.6 && y < 24.0) {
    // A salon's mirror in a ring of bulbs, the room's own dusk in it.
    let rim = min(6.4 - mx, min(y - 9.6, 24.0 - y));
    room = mix(vec3f(0.10,0.15,0.17), vec3f(0.34,0.40,0.40), smoothstep(-3.0, 3.0, mx - (y - 16.0) * 0.7));
    if (rim < 1.1) {
      let bulb = abs(fract((mx + y) / 2.2) - 0.5) * 2.2;
      room = vec3f(0.40,0.30,0.22) + vec3f(1.9,1.45,0.95) * smoothstep(0.75, 0.35, bulb);
    }
  } else if (y > 4.0 && y < 22.0 && unit < 0.90) {
    let row = floor((y - 4.0) / 6.0);
    let fy = (y - 4.0) % 6.0;
    room *= 0.17 + 0.41 * smoothstep(0.0, 6.0, fy);
    if (fy < 0.55 || unit < 0.035) {
      room = wood * select(0.45, 1.5, fy < 0.14);
    } else {
      let stock = shopStock(trade, x, fy, row, seed);
      if (stock.x >= 0.0) { room = stock; }
    }
  }
  room *= (0.45 + light) * (0.48 + night * 0.72) * mix(1.0, 0.60, smoothstep(0.0, 4.0, around));
  // Counter top, kickboard and fluted timber front.
  let counter = q + ray * 11.0;
  if (side > 11.0 && counter.y < 10.5 && counter.x > 4.0) {
    room = wood * (0.35 + 0.32 * fract(counter.x * 0.55));
    if (counter.y > 9.7) { room = vec3f(0.78,0.50,0.30) * (0.58 + night); }
  }
  // Hand-blown pendants, with a local bloom that stays confined to the glass.
  let pt = q + ray * 7.0;
  let period = w / max(1.0, round(w / 17.5));
  let d = vec2f((fract(pt.x / period) - 0.5) * period, pt.y - 20.7 - 1.4 * (seed % 2.0));
  if (side > 7.0) {
    room += lamp * (1.5 + night * 1.75) / (1.0 + dot(d,d) * 0.47);
    if (abs(d.x) < 0.13 && d.y > 0.9) { room = vec3f(0.04,0.03,0.02); }
    if (length(d * vec2f(0.93,1.12)) < 1.14) { room = vec3f(4.5,2.9,1.1); }
    if (d.y > 0.3 && d.y < 2.1 && abs(d.x) < 2.35 - d.y * 0.88) {
      room = mix(wood, vec3f(0.96,0.57,0.2), smoothstep(0.0, 1.0, 1.6 - d.y));
    }
  }
  // Foreground terracotta tubs with overlapping leaves, or a fruit stand.
  let box = q + ray * 3.5;
  let u = box.x - w * 0.66;
  let v = box.y - 7.0;
  if (side > 3.5 && v >= 0.0) {
    if (trade == 1u) {
      // A padded chair on its chrome post, turned to the mirrors.
      let red = mix(vec3f(0.30,0.03,0.04), vec3f(0.05,0.16,0.18), step(0.5, shopHash(seed + 7.0)));
      let seat = vec2f(abs(u), v);
      if (seat.x < 2.7 && v > 2.6 && v < 4.2) { room = red * (1.5 - 0.3 * abs(v - 3.6)); }
      else if (seat.x < 2.2 && v >= 4.2 && v < 9.6) { room = red * (1.25 - 0.25 * abs(fract(u * 0.7) - 0.5)); }
      else if (seat.x < 1.2 && v >= 9.9 && v < 11.3) { room = red * 1.2; }
      else if (seat.x > 2.5 && seat.x < 3.2 && v > 4.4 && v < 5.6) { room = vec3f(0.55,0.56,0.58); }
      else if (seat.x < 0.4 && v <= 2.6) { room = vec3f(0.42,0.43,0.45); }
    } else if (trade == 3u) {
      // A lit glass case of cakes, two shelves high.
      if (abs(u) < 9.0 && v < 7.0) {
        let shelf = v % 3.4;
        let cake = fract(u / 2.6 + floor(v / 3.4) * 0.5) - 0.5;
        let kind = shopHash(floor(u / 2.6 + floor(v / 3.4) * 0.5) + seed);
        room = vec3f(0.52,0.34,0.17) * 0.8;
        if (shelf < 0.35 || abs(u) > 8.7 || v > 6.7) { room = vec3f(0.72,0.55,0.30); }
        else if (abs(cake) < 0.36 && shelf < 1.5 + kind) {
          room = mix(vec3f(0.85,0.70,0.48), mix(vec3f(0.30,0.11,0.04), vec3f(0.75,0.16,0.14), step(0.6,kind)), step(0.95, shelf));
        }
      }
    } else if (trade == 5u) {
      // A low table with books piled on it.
      if (abs(u) < 7.0 && v < 1.2) { room = wood * 1.6; }
      let pile = floor(u / 2.8);
      if (abs(u) < 6.6 && v >= 1.2 && v < 2.2 + 2.6 * shopHash(pile + seed) && fract(u / 2.8) > 0.1) {
        let k = shopHash(floor(v / 0.55) + pile * 13.0);
        room = mix(vec3f(0.50,0.10,0.06), vec3f(0.08,0.22,0.36), k) * select(1.0, 0.45, fract(v / 0.55) < 0.2);
      }
    } else if (trade == 4u || (trade == 0u && bay >= 2.0) || (trade != 2u && bay < 2.0)) {
      if (abs(u) < 2.0 + v * 0.19 && v < 3.3) { room = wood * select(1.0,2.2,v > 2.7); }
      if (v > 3.3 && v < 10.4 && abs(u) < 5.5) {
        let leaf = floor(atan2(u, v - 3.0) * 4.0);
        let stem = shopHash(leaf + seed);
        let shape = length(vec2f(u,(v - 3.0) * 0.72));
        if (shape < 3.4 + stem * 2.1) {
          room = vec3f(0.055,0.19,0.047) * (0.6 + stem * 2.0) * (0.45 + shape * 0.19);
        }
      }
    } else if (abs(u) < 8.0 && v < 5.0) {
      let cell = vec2f(u * 0.55, v * 0.55);
      if (v < 1.4) { room = wood * 1.35; }
      else if (length(fract(cell) - 0.5) < 0.47) {
        room = mix(vec3f(0.75,0.035,0.01), vec3f(1.0,0.66,0.02), shopHash(floor(cell.x) + floor(cell.y) * 9.0));
      }
    }
  }
  let sky = vec3f(0.072,0.17,0.26) * (0.25 + smoothstep(6.0,26.0,q.y));
  let reflection = sky * (0.4 + 0.6 * smoothstep(0.47,0.5,fract((q.x + ray.x * 20.0) / 27.0)));
  return room * mix(vec3f(1.25,1.03,0.83), vec3f(0.61,0.72,0.8), day) + day * reflection + vec3f(0.012,0.015,0.024);
}

// A wordless neon blade over a shop with no name in the directory. Each has
// one of five pictures and five tubes, so neighbours differ (#2504).
// pick: which of five tubes (by fives) and five pictures, from neonPick in shop-joinery.ts; sign-light.ts lights the road by the same.
fn neonBlade(p: vec2f, pick: u32, night: f32) -> vec3f {
  let tubes = array<vec3f,5>(vec3f(0.025,0.85,1.0), vec3f(1.0,0.044,0.26), vec3f(1.0,0.42,0.05),
    vec3f(0.10,0.95,0.42), vec3f(0.62,0.16,1.0));
  let tube = tubes[pick / 5u];
  let other = tubes[(pick / 5u + 1u + pick % 3u) % 5u];
  let warm = vec3f(1.0,0.60,0.085);
  let hot = 1.25 + night * 3.4;
  let edge = min(4.0 - abs(p.x), 9.0 - abs(p.y));
  var col = vec3f(0.022,0.043,0.086) + hot * tube / (1.0 + edge * edge * 30.0);
  var d = 9.0;
  var ink = warm;
  switch (pick % 5u) {
    case 0u: {
      // Two stars and a checked band.
      if (abs(p.y) < 2.9 && abs(p.x) < 2.26 && (floor(p.y / 1.45) + floor(p.x / 1.5 + 0.5)) % 2.0 == 0.0) {
        col += other * 0.8 * hot;
      }
      let q = vec2f(p.x, abs(p.y) - 5.7);
      d = abs(length(q) - (1.85 + 0.59 * cos(5.0 * atan2(q.x, q.y))));
    }
    case 1u: {
      // Three paper lanterns on one cord, ribbed, with a tassel.
      let k = clamp(round(p.y / 5.2), -1.0, 1.0);
      let q = vec2f(p.x, (p.y - k * 5.2) * 1.3);
      d = min(abs(length(q) - 2.15), abs(length(q * vec2f(2.3,1.0)) - 2.15));
      if (length(q) < 2.15) { col += vec3f(1.0,0.09,0.03) * 0.28 * hot; }
      if (abs(q.y) > 2.15) { d = min(d, abs(p.x)); }
    }
    case 2u: {
      // The sun over four rows of waves.
      d = abs(length(p - vec2f(0.0,5.2)) - 2.0);
      if (p.y < 2.3 && p.y > -8.0 && abs(p.x) < 3.2) {
        d = abs(fract((p.y + 0.55 * cos(p.x * 1.96)) / 2.5) - 0.5) * 2.5;
        ink = other;
      }
    }
    case 3u: {
      // A cup, its saucer and three curls of steam.
      let q = p - vec2f(0.0,-2.4);
      if (q.y < 0.0) { d = min(abs(length(q) - 2.5), max(abs(q.y + 4.0), abs(q.x) - 3.0)); }
      else {
        d = max(q.y, abs(q.x) - 2.5);
        let x = q.x + 0.5 * sin(q.y * 1.25);
        let curl = max(abs(x - clamp(round(x / 1.5), -1.0, 1.0) * 1.5), max(1.4 - q.y, q.y - 8.4));
        if (curl < d) { d = max(curl,0.0); ink = other; }
      }
    }
    default: {
      // Five chevrons, pointing down to the door.
      let v = p.y - abs(p.x) * 0.75;
      if (abs(p.x) < 2.7 && abs(p.y) < 7.9) { d = abs(fract(v / 3.1) - 0.5) * 3.1; }
      if (u32(floor(v / 3.1) + 40.0) % 2u == 0u) { ink = other; }
    }
  }
  return col + ink * hot / (1.0 + d * d * 27.0);
}

// The gilt picture on the fascia of a shop with no name in the directory.
fn giltBadge(p: vec2f, seed: f32) -> bool {
  let r = length(p);
  let d = abs(p);
  switch (u32(shopHash(seed + 11.0) * 7.0)) {
    case 0u: {
      let rays = abs(fract(atan2(p.y,p.x) * 1.91) - 0.5);
      return r < 0.84 || (r > 1.1 && r < 2.10 && rays < 0.17) || abs(r-2.42) < 0.105;
    }
    case 1u: {
      // Handle, bowl, saucer and three curls of steam.
      return (abs(length(p - vec2f(1.19,0.0))-0.63) < 0.16)
        || (r < 1.48 && p.y < 0.41) || (d.x < 1.88 && abs(p.y+1.79)<0.13)
        || (p.y>0.78 && p.y<2.25 && d.x < 1.01 && abs(fract(p.x*1.5+0.5+0.14*sin(p.y*3.5))-0.5)<0.14);
    }
    case 2u: { return r < 1.52 + 0.64 * cos(5.0*atan2(p.x,p.y)) || abs(r-2.53)<0.1; }
    case 3u: {
      // A ribbed lantern with its cap, foot and tassel.
      let body = length(p * vec2f(0.82,1.1));
      return (body < 1.6 && abs(fract(p.x * 1.15 + 0.5) - 0.5) > 0.13)
        || (d.x < 0.75 && d.y > 1.5 && d.y < 1.85) || (d.x < 0.12 && d.y > 1.8 && d.y < 2.6);
    }
    case 4u: {
      // An open fan.
      let q = p + vec2f(0.0,1.7);
      let fan = length(q);
      return (abs(q.x) < q.y * 1.35 + 0.1 && fan < 3.5 && (fan > 3.2 || (fan > 1.5 && abs(fract(atan2(q.x,q.y) * 3.2) - 0.5) < 0.33))) || fan < 0.4;
    }
    case 5u: {
      // A plum blossom, five round petals.
      let petal = fract(atan2(p.x,p.y) / 1.2566 + 0.5) - 0.5;
      let at = r * vec2f(sin(petal * 1.2566), cos(petal * 1.2566)) - vec2f(0.0,1.42);
      return (length(at) < 0.80 && r > 0.75) || r < 0.42;
    }
    default: {
      // Two fish, nose to tail.
      let q = p * select(-1.0, 1.0, p.y > 0.0) - vec2f(0.0,1.15);
      let fish = length(q * vec2f(0.62,1.45)) < 0.98 && length(q - vec2f(0.95,0.12)) > 0.17;
      return fish || (q.x < -1.35 && q.x > -2.35 && abs(q.y) < (-1.2 - q.x) * 0.75);
    }
  }
}

${STREET_TRIM}
// Where a blast reached a front and left the wall behind it standing (joinery-damage.ts): soot over what was there, with
// the wood split pale in places, and behind a pane that is out the room, dark, with teeth of glass left in the frame.
fn burst(i: Out, whole: vec3f, light: vec3f) -> vec3f {
  if (i.both < 1.5) { return whole; }
  let mat = -i.glow;
  let tall = select(select(6.5, 36.0, mat == 1.0 || mat == 4.0 || mat == 5.0), max(1.0, i.uvRect.z), mat >= 10.0 && mat != 26.0);
  let at = i.uv * vec2f(max(i.uvRect.x, 1.0), tall);
  let chip = floor(at / vec2f(0.9, 2.3) + vec2f(0.0, shopHash(floor(at.x / 0.9) + 3.0)));
  let n = shopHash(chip.x * 7.13 + chip.y * 131.7 + 11.0);
  let char = vec3f(0.030, 0.026, 0.024) * light;
  if (mat == 1.0) {
    let tooth = fract(at / 4.6);
    let which = shopHash(floor(at.x / 4.6) * 3.7 + floor(at.y / 4.6) * 57.3 + 2.0);
    let glass = which > 0.74 && tooth.y < 1.3 * abs(tooth.x - 0.3 - 0.4 * which);
    return select(char * 0.4 + whole * 0.34, mix(whole, light * vec3f(0.34, 0.42, 0.44), 0.5), glass && at.y > 11.0);
  }
  if (n > 0.88) { return vec3f(0.33, 0.21, 0.115) * light; }
  return mix(char, whole, 0.10 + 0.26 * n);
}

fn shopFinish(i: Out, sun: vec3f, sky: vec3f) -> vec3f {
  let mat = -i.glow;
  if (mat >= 10.0 && mat != 22.0) { return streetTrim(i,mat,sun,sky); }
  let w = i.uvRect.x;
  let seed = i.uvRect.y;
  let pattern = u32(seed) % 6u;
  let day = u.day;
  let night = 1.0 - day;
  let light = sky + sun * 0.59;
  let awning = mat >= 6.0 && mat <= 8.0;
  // The bays (0 and 1) stand on the pavement; the rest of the joinery is over the splash.
  let cover = select(shopRainCover(shopRain, i.norm.y, awning, select(80.0, max(i.uv.y * 36.0 - 4.0, 0.0), mat < 2.0)), 0.0, mat == 22.0);
  let dryPaint = array<vec3f,6>(vec3f(0.027,0.16,0.118), vec3f(0.36,0.105,0.049), vec3f(0.045,0.115,0.21),
    vec3f(0.16,0.072,0.042), vec3f(0.44,0.33,0.19), vec3f(0.035,0.17,0.155))[pattern];
  let dryCream = vec3f(1.06,0.87,0.61);
  let paint = shopWetPaint(dryPaint, ${PAINTED.porosity.toFixed(2)}, cover);
  let cream = shopWetPaint(dryCream, ${PAINTED.porosity.toFixed(2)}, cover);
  // Gilt takes a film and no darkening. Glass and neon keep their own light.
  let gold = vec3f(1.1,0.61,0.18);
  let uv = i.uv;
  let rim = min(uv.x,1.0 - uv.x);
  if (mat == 9.0) { return neonBlade((uv - 0.5) * vec2f(9.0,19.0), u32(i.uvRect.w), night); }
  if (mat >= 6.0) {
    let canvas = array<vec3f,6>(vec3f(0.78,0.032,0.062), vec3f(0.024,0.31,0.25), vec3f(0.75,0.145,0.038),
      vec3f(0.075,0.195,0.46), vec3f(0.54,0.026,0.064), vec3f(0.035,0.30,0.16))[pattern];
    let bands = 2.0 * round(w / 7.0);
    let s = uv.x * bands;
    let fold = abs(fract(s) - 0.5);
    let striped = pattern != 1u && pattern != 4u;
    var fabric = select(canvas, dryCream, striped && floor(s) % 2.0 > 0.5);
    var factor = 1.0 - 0.24 * smoothstep(0.32,0.5,fold);
    if (mat == 22.0) {
      let batten = select(1.0,0.60,rim*w < 0.72 || uv.y < 0.04 || uv.y > 0.96);
      return mix(paint,canvas,0.28) * light * batten * (0.4+0.24*uv.y);
    }
    if (mat == 8.0) {
      if (uv.y > 1.0 - uv.x * (3.0 / 5.88)) { discard; }
      fabric = canvas * 0.56;
    } else if (mat == 7.0) {
      // A straight piped hem for plain canvas, a scallop for stripes.
      let bottom = select(0.035,fold * fold * 0.64,striped);
      if (uv.y < bottom) { discard; }
      if (uv.y - bottom < 0.075 || uv.y > 0.96) { fabric = dryCream * 0.78; }
      factor *= 0.89 + 0.18 * uv.y;
    } else {
      factor *= select(0.38, 1.22 - uv.y * 0.32, i.uFront > 0.5);
    }
    shopFilm = shopWetFilm(${CANVAS.baseRough.toFixed(2)}, cover);
    return shopWetPaint(fabric, ${CANVAS.porosity.toFixed(2)}, cover) * factor * (light + night * vec3f(0.19,0.105,0.045));
  }
  if (mat >= 2.0) { shopFilm = shopWetFilm(${PAINTED.baseRough.toFixed(2)}, cover); }
  if (mat == 2.0) {
    let rail = min(uv.y,1.0 - uv.y);
    if (rail < 0.054) { return gold * light; }
    if (rail < 0.13 || rim * w < 1.5) { return paint * light * 0.6; }
    // Gilt sunbursts and paired rules on unsigned bays. Keep the directory
    // as the sole source of words and genuine delivery addresses.
    if (i.uvRect.w == 0.0) {
      let p = (uv - 0.5) * vec2f(w,8.0);
      let dx = abs(p.x);
      let dy = abs(p.y);
      let badge = giltBadge(p, seed);
      let scroll = dx > 3.35 && rim * w > 2.6 &&
        (dy < 0.11 || (abs(dy-0.58) < 0.077 && dx > 5.5 && rim * w > 4.5));
      let diamond = abs(dx - 4.35) + dy < 0.86 || abs(rim * w - 3.3) + dy < 0.72;
      if (badge || scroll || diamond) { return gold * (light + night * 1.45); }
    }
    return paint * light * (0.95 + uv.y * 0.37 - 0.62 * smoothstep(0.61,1.0,uv.y));
  }
  if (mat == 3.0) { return cream * light * (0.58 + uv.y * 0.54); }
  if (mat == 4.0) {
    let capital = uv.y > 0.85 || uv.y < 0.31;
    return paint * light * select(0.46 + rim * 2.2, 1.6, capital || (rim > 0.11 && rim < 0.20));
  }
  if (mat == 5.0) {
    // A shopfront's end gives its depth in cells: framed panels, one over the other. A bracket or a tray gives none.
    let deep = i.uvRect.w;
    if (deep <= 0.0) { return paint * light * 0.63; }
    let v = uv.y * 41.5;
    let low = select(select(0.0, 11.5, v > 11.5), 34.5, v > 34.5);
    let high = select(select(11.5, 34.5, v > 11.5), 41.5, v > 34.5);
    let field = min(rim * deep, min(v - low, high - v)) - 0.9;
    if (field < 0.0) { return paint * light * 0.80; }
    // The moulding: in shadow under its rail, catching the sky at its foot.
    if (field < 0.35) { return paint * light * select(0.34, 1.25, v - low < 1.4); }
    return paint * light * 0.60;
  }
  let x = uv.x * w;
  let y = uv.y * 36.0 - 4.0;
  let flip = seed % 2.0 == 0.0;
  let a = select(x, w - x, flip);
  let door = w > 30.0 && a < 14.0;
  let start = select(2.0, 14.0, w > 30.0);
  let span = w - 2.0 - start;
  let panes = max(1.0,round(span / 17.0));
  let panel = fract((a - start) * panes / span);
  let edge = min(panel, 1.0 - panel) * span / panes;
  let border = select(edge, min(14.0 - a, a - 2.0), door);
  let lintel = y > 24.0 && y < 25.2;
  let transom = y > 25.2;
  let post = border < select(0.50,1.3,door);
  let wash = light + night * vec3f(0.28,0.12,0.04) * clamp(y / 22.0,0.0,1.0);
  if (door && a > 11.5 && a < 12.1 && y > 10.0 && y < 14.7) { return gold * (wash + 0.37); }
  if (post || lintel || y > 30.2 || (transom && edge < 0.66)) {
    return paint * wash * select(1.35,0.46,border < 0.25 || y > 30.2 || (y < 24.45 && lintel));
  }
  if (y < 7.0) {
    let relief = min(border, min(y - 1.4,6.3 - y));
    if (y > 6.5) { return cream * wash * 0.77; }
    if (relief < 0.45) { return paint * wash; }
    return paint * wash * select(0.43,1.8,relief < 0.78);
  }
  let ndc = i.curClip.xy / i.curClip.w;
  let viewRay = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let ray = vec2f(dot(viewRay.xz, vec2f(i.norm.z,-i.norm.x)),viewRay.y) / max(0.15,abs(dot(viewRay,i.norm)));
  rejectPaneHistory = true;
  var glass = shopRoom(vec2f(x,y), ray, w, seed, day, u32(i.uvRect.w));
  glass *= 0.50 + 0.50 * smoothstep(0.0,1.25,min(border - 0.5,abs(y - 24.5)));
  if (transom) { glass = glass * 0.45 + night * vec3f(0.46,0.21,0.057); }
  if (door) { glass *= 0.54; }
  return glass;
}
`
