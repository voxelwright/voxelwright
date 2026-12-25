import { SURFACE_CLASSES } from './material/surface-class.ts'

const { concrete: CONCRETE } = SURFACE_CLASSES

/**
 * The pavement at the two ends of a stone foundation (material 24), as cells over the panel's base in quarter cells:
 * ten bits each, exact in the one float of the instance the shader does not otherwise read. The panel is level and starts
 * under the ground, the street climbs past it, so its own height says nothing about where the splash is (#2648).
 */
export const packPavement = (left: number, right: number): number => {
  const quarters = (cells: number) => Math.min(1023, Math.max(0, Math.round(cells * 4) || 0))
  return quarters(left) + 1024 * quarters(right)
}

/** Sidewalk-contact plinth patina on drawn stone foundations (material 24), shared by WGSL and CPU checks (#2648). */
export const PLINTH_FOOT = {
  min: 0.72,
  loCells: 4.0,
  hiCells: 9.0,
} as const

/** CPU mirror of WGSL `plinthFootGrade`: grounded sidewalk-contact attenuation on the lowest stone courses (0..90 cm). */
export function plinthFootGrade(overCells: number): number {
  const h = Number.isFinite(overCells) ? Math.max(0, overCells) : 0
  const t = Math.max(0, Math.min(1, (h - PLINTH_FOOT.loCells) / (PLINTH_FOOT.hiCells - PLINTH_FOOT.loCells)))
  const s = t * t * (3 - 2 * t)
  return PLINTH_FOOT.min + (1 - PLINTH_FOOT.min) * s
}

// Close detail along the real wall and the angled cheeks of projecting bays.
// The march supplies the wall's sun visibility and draws the voxel backing.
export const STREET_TRIM = /* wgsl */ `
// Cells over the pavement at u along a foundation, from packPavement in street-trim.ts.
fn trimOverPavement(packed: f32, u: f32, y: f32) -> f32 {
  let right = floor(packed / 1024.0);
  return max(y - mix(packed - 1024.0 * right, right, u) * 0.25, 0.0);
}
// Grounded sidewalk-contact patina on the lowest stone courses (0..90 cm), holding across noon, fog, rain, dusk, and night (#2648).
fn plinthFootGrade(over: f32) -> f32 {
  return mix(${PLINTH_FOOT.min.toFixed(2)}, 1.0, smoothstep(${PLINTH_FOOT.loCells.toFixed(1)}, ${PLINTH_FOOT.hiCells.toFixed(1)}, max(over, 0.0)));
}
fn streetTrim(i: Out, mat: f32, sun: vec3f, sky: vec3f) -> vec3f {
  let uv = i.uv;
  let w = i.uvRect.x;
  let seed = i.uvRect.y;
  let height = i.uvRect.z;
  let pane = i.uvRect.w;
  let day = u.day;
  let night = 1.0 - day;
  let tint = mix(vec3f(1.58,1.48,1.35), vec3f(1.38,1.52,1.64), (seed%4.0)*0.24);
  let light = sky + sun * 0.58;
  let trim = tint * light;
  let edge = min(uv.x,1.0-uv.x);
  let side = edge * w;
  let v = uv.y;
  let y = v * height;
  let dark = trim * vec3f(0.25,0.26,0.3);
  if (mat == 26.0) {
    // Full-height boards under the cornice. A small bevel catches the
    // light between the facets, and siding courses follow the local datum.
    let top = (1.0 - v) * w;
    let bevel = smoothstep(0.015,0.037,edge) - smoothstep(0.038,0.048,edge);
    let corner = select(1.0,0.60 + 0.55*bevel,edge<0.052);
    let course = top / 2.2;
    let board = 0.953 + 0.059 * shopHash(floor(course)) + 0.035 * fract(course);
    let occlusion = (0.45+0.55*smoothstep(1.3,7.3,top)) * (0.65+0.35*smoothstep(0.0,4.0,v*w));
    return i.uvRect.yzw * (sky + sun * 0.87) * occlusion * board * corner;
  }
  if (mat == 25.0) {
    // Panelled carriage door, clerestory lights and a recessed handle.
    let teak = mix(vec3f(0.37,0.095,0.037),vec3f(0.048,0.161,0.185),seed%2.0) *
      (sky + sun * 0.79);
    if (side < 1.63 || y > height - 1.13) { return trim * select(0.64,0.98,side>0.45); }
    if (side < 2.12 || y > height - 1.62) {return dark * 0.55;}
    let sx = abs(fract((uv.x*w-2.12)/(w-4.24)*4.0)-0.5)*2.0;
    let sy = abs(fract((y-2.7)/4.9)-0.5)*2.0;
    let inset = max(sx,sy);
    if (y > 17.4 && inset < 0.70) {
      return mix(vec3f(0.015,0.046,0.082),vec3f(0.131,0.237,0.312),sy) * (0.49+day*0.55);
    }
    if (abs(uv.x-0.5)<0.039 && abs(y-7.6)<0.41) {return dark;}
    return teak * select(select(0.76,1.32,sy > 0.57),select(0.45,1.08,inset>0.79),inset>0.69);
  }
  if (mat == 24.0) {
    let course = floor(y / 3.5);
    let joint = fract(uv.x * w / 9.0 + course * 0.5);
    let ashlar = shopHash(floor(uv.x * w / 9.0 + course * 0.5) + 4.0 * course);
    // Rain bounces off the pavement onto the foot of the foundation and soaks in as it does into the paving.
    let cover = shopRainCover(shopRain, i.norm.y, false, trimOverPavement(pane, uv.x, y));
    let stone = shopWetPaint(tint * (0.34 + 0.10 * ashlar), ${CONCRETE.porosity.toFixed(2)}, cover);
    shopFilm = shopWetFilm(${CONCRETE.baseRough.toFixed(2)}, cover);
    let foot = plinthFootGrade(trimOverPavement(pane, uv.x, y));
    return stone * light * foot * select(1.0,0.56,joint < 0.025 || fract(y/3.5)<0.073);
  }
  if (mat == 21.0) { return trim * 0.72; }
  if (mat == 20.0) {
    // A weathered two-tower bridge painting on an exposed party wall.
    // Draw in wall coordinates so the paint stays put as the eye moves.
    let x = uv.x;
    let aspect = w / height;
    let sea = vec3f(0.065,0.30,0.37);
    let horizonLine = 0.31;
    let sunX = select(0.29,0.69,seed%2.0 == 0.0);
    let sunD = length(vec2f((x-sunX)*aspect,v-0.58));
    var paint = mix(vec3f(0.96,0.53,0.27),vec3f(0.09,0.42,0.60),smoothstep(0.31,0.94,v));
    if (sunD < 0.29 && (v>0.58 || fract(v*25.0)>0.21)) {paint = vec3f(1.1,0.77,0.36);}
    let hills = 0.39 + 0.043*sin(x*22.0) + 0.067*cos(x*11.2) + 0.012*sin(x*62.0);
    if (v < hills) {paint = vec3f(0.12,0.29,0.32);}
    if (v < horizonLine) {
      paint = sea * (0.58 + 0.42*fract(v*14.0));
      if (abs(x-sunX)<0.09 && fract(v*24.0 + x*1.4)>0.65) {paint = vec3f(0.94,0.58,0.29);}
    }
    let d = abs(x-0.5);
    let pier = abs(d-0.23)*aspect;
    let deck = 0.40 + x*0.027;
    let cable = deck + 0.05 + 0.375 * pow(1.0 - min(1.0,pier/(0.23*aspect)),2.0);
    if (abs(v - cable) < 0.009 || (v < cable && v > deck && abs(fract(x*40.0)-0.5)<0.09)
        || abs(v - deck) < 0.021 || (v > 0.18 && v < 0.88 && pier < 0.035 &&
        (pier>0.014 || fract((v-deck)*6.0)<0.25))) {
      paint = vec3f(0.58,0.107,0.053);
    }
    if (v < 0.18 * (1.0+cos(x*12.0)) || v < 0.045) {paint = vec3f(0.035,0.097,0.12);}
    let row = floor(y/2.0);
    let brick = shopHash(floor((x*w + (row%2.0)*3.0)/6.0) + row * 51.0);
    let border = min(side,min(y,height-y));
    if (border < 0.38 || (brick < 0.09 && border < 1.8)) {discard;}
    if (border < 1.35) {paint = vec3f(0.92,0.75,0.55);}
    return mix(paint,vec3f(0.59,0.53,0.43),0.10+brick*0.21) * (0.92+0.08*brick) *
      (vec3f(0.083,0.113,0.21)*night + 0.71*day+0.37*sun);
  }
  if (mat == 13.0) {
    // Paired brackets and a recessed frieze with small dentils at half pitch.
    let phase = uv.x * max(1.0, round(w / 8.4));
    let d = abs(fract(phase+0.5)-0.5);
    let bevel = 0.132 + v * 0.092;
    var base = trim * (0.37 - 0.24 * v);
    if (v < 0.16) { base = trim * (0.72 + 0.28 * v); }
    if (v > 0.68 && abs(fract(phase * 4.0) - 0.5) < 0.28) {
      base = trim * select(0.32,0.68,v > 0.76);
    }
    if (d < bevel && v > 0.13) {
      base = trim * select(0.65,0.98,d < bevel - 0.048);
      if (v < 0.24 || v > 0.84) { base *= 0.78; }
    }
    return base;
  }
  if (mat == 14.0) { return trim * (0.25 + 0.35 * uv.y); }
  if (mat == 15.0 || mat == 12.0) {
    let tone = select(0.90 + v * 0.29, 0.58, v < 0.22 || (v > 0.67 && v < 0.78));
    return trim * tone;
  }
  if (mat == 16.0) {
    // A recessed field of the same paint, with a fine shadow at the
    // top and sides. The reveal faces the sky at the bottom.
    let border = min(side,min(v,1.0-v)*height);
    if (border > 0.71) { discard; }
    let lip = v < 0.16 || (border < 0.14 && v < 0.8);
    return trim * select(select(0.16,0.38,border<0.27),0.72,lip);
  }
  if (mat == 18.0) {
    let ridges = fract(uv.x * 4.0);
    if (v < 0.23 || v > 0.81) {
      return trim * select(0.62,1.13,abs(v-0.2)<0.018 || v > 0.88);
    }
    return trim * (0.8 + ridges * 0.27);
  }
  if (mat == 17.0) {
    let teak = vec3f(0.31,0.092,0.034) * (sky + sun * 0.45);
    let inset = min(abs(fract(uv.x*2.0)-0.5)*2.0,1.0);
    if (v > 0.79) {
      if (v < 0.85 || side < 1.0 || inset > 0.94) { return trim * 0.83; }
      return vec3f(0.018,0.043,0.062) + night * vec3f(0.9,0.36,0.065);
    }
    if (uv.x > 0.88 && uv.x < 0.925 && v > 0.36 && v < 0.51) {return vec3f(0.95,0.56,0.15);}
    let panel = max(inset, abs(v - select(0.22,0.60,v>0.40))/0.20);
    if (panel < 0.59 && v > 0.40) {return vec3f(0.016,0.053,0.095);}
    return teak * select(select(0.50,1.6,panel>0.58),0.97,panel>0.74);
  }
  // Mortised frame, recessed stop and the meeting rail of the two sashes.
  let casing = select(min(1.34, w * 0.114),0.78,mat == 11.0);
  let border = min(side, min(y,height-y));
  if (border < casing) {
    let moulding = select(0.75,1.03,border > 0.25 && border < casing - 0.34);
    return trim * moulding * (0.81 + 0.19 * smoothstep(0.0,0.22,1.0-v));
  }
  if (abs(v-0.48)*height < 0.42 || (w > 19.0 && abs(uv.x-0.5)*w < 0.65)) {
    return trim * select(0.62,0.91,v>0.48);
  }
  if (border < casing + 0.37) { return dark * 0.36; }
  let ndc = i.curClip.xy / i.curClip.w;
  let ray = normalize(u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y));
  return sashRoom(i, ray, vec2f(uv.x * w, y), vec2f(w, height), border - casing, sun, sky);
}
// The home behind an upper sash (#1440): one box of a room seen with parallax, its dressing at the glass, and the
// street mirrored in the pane. The pane's own byte (bay.rs \`window_glass\`) says whether it is lit and how warm, so
// the cells a broken window shows are the same room.
fn sashRoom(i: Out, ray: vec3f, at: vec2f, size: vec2f, border: f32, sun: vec3f, sky: vec3f) -> vec3f {
  let seed = i.uvRect.y;
  let pane = i.uvRect.w;
  let day = u.day;
  let night = 1.0 - day;
  let h1 = shopHash(seed * 1.37 + size.x * 3.1 + 0.7);
  let h2 = shopHash(seed * 2.91 + 17.3);
  let h3 = shopHash(seed * 0.73 + 41.9);
  let uv = at / size;
  let right = vec3f(i.norm.z, 0.0, -i.norm.x);
  let into = max(-dot(ray, i.norm), 0.06);
  let slant = vec2f(dot(ray, right), ray.y) / into;

  // The room: 2.6 to 4 m deep, a little wider than its window, floor and ceiling in their places.
  let deep = 26.0 + 14.0 * h2;
  let lo = vec2f(-7.0 - 8.0 * h3, -7.0);
  let hi = vec2f(size.x + 7.0 + 8.0 * fract(h3 * 7.0), size.y + 3.5);
  let toX = select((lo.x - at.x) / min(slant.x, -1e-3), (hi.x - at.x) / max(slant.x, 1e-3), slant.x > 0.0);
  let toY = select((lo.y - at.y) / min(slant.y, -1e-3), (hi.y - at.y) / max(slant.y, 1e-3), slant.y > 0.0);
  let d = min(deep, min(toX, toY));
  let hit = at + slant * d;
  let paper = select(select(select(vec3f(0.62,0.50,0.36), vec3f(0.40,0.47,0.36), h1 > 0.35), vec3f(0.60,0.34,0.24), h1 > 0.6), vec3f(0.34,0.42,0.50), h1 > 0.82);
  var wall = paper;
  if (d >= deep - 0.01) {
    // A picture, a doorway or a bookcase on the far wall.
    let q = (hit - lo) / (hi - lo);
    let item = fract(h2 * 5.0);
    if (item < 0.4) {
      let frame = abs(q - vec2f(0.34 + 0.3 * h3, 0.60)) - vec2f(0.12, 0.13);
      if (max(frame.x, frame.y) < 0.0) { wall = select(vec3f(0.10,0.075,0.05), vec3f(0.30,0.38,0.40) * (0.6 + 0.8 * h1), max(frame.x, frame.y) < -0.02); }
    } else if (item < 0.7) {
      if (q.y < 0.74 && abs(q.x - 0.3 - 0.4 * h3) < 0.14) { wall = paper * 0.34; }
    } else if (q.y < 0.62 && abs(q.x - 0.5) < 0.36) {
      let shelf = q.y * 16.0;
      wall = select(mix(vec3f(0.36,0.13,0.08), vec3f(0.16,0.26,0.30), shopHash(floor(q.x * 46.0) + floor(shelf) * 13.0 + seed)), vec3f(0.20,0.11,0.06), fract(shelf) < 0.16);
    }
  } else if (toY < toX) { wall = select(vec3f(0.27,0.15,0.08), vec3f(0.74,0.70,0.62), slant.y > 0.0); }
  // Light: the window by day, a lamp in one corner by night.
  let lampAt = vec3f(mix(lo.x + 5.0, hi.x - 5.0, step(0.5, h2)), size.y * 0.62, deep * 0.7);
  let gap = vec3f(hit, d) - lampAt;
  let pool = 1.0 / (1.0 + dot(gap, gap) * 0.0065);
  let daylight = mix(vec3f(dot(sky, vec3f(0.2126,0.7152,0.0722))), sky, 0.25) * (0.42 + 1.0 / (1.0 + d * 0.10));
  let lit = pane >= 249.0 && pane <= 253.0;
  // Lit rooms replace reflections completely at night. Unlit rooms retain the view of the sky.
  rejectPaneHistory = day > 0.0 || !lit;
  var lamp = mix(vec3f(1.0,0.47,0.14), vec3f(1.0,0.62,0.30), h3);
  var power = 0.0;
  if (pane == 249.0) { power = 0.72; lamp = vec3f(1.0,0.40,0.12); }
  if (pane == 250.0) { power = 1.25; }
  if (pane == 251.0) { power = 1.75; }
  if (pane == 252.0) { power = 1.55; lamp = vec3f(1.0,0.74,0.46); }
  if (pane == 253.0) { power = 1.0; lamp = vec3f(0.34,0.55,0.86); }
  let glow = lamp * power * (0.40 * day + night);
  var room = wall * (daylight * day + glow * (0.26 + 2.1 * pool));
  let bulb = length((gap.xy - slant * gap.z) * vec2f(1.0, 1.25));
  if (power > 0.0 && pane != 253.0 && fract(h1 * 9.0) < 0.6) { room += glow * (1.0 - smoothstep(1.5, 2.6, bulb)) * 1.6; }

  // Dressing a hand's width behind the glass, so it slides a little against the frame.
  let near = (at + slant * 1.6) / size;
  let edge = min(near.x, 1.0 - near.x);
  let cloth = mix(vec3f(0.86,0.80,0.68), select(vec3f(0.74,0.62,0.50), vec3f(0.56,0.62,0.60), h3 > 0.5), step(0.62, h2));
  let front = mix(vec3f(dot(sky, vec3f(0.2126,0.7152,0.0722))), sky, 0.3) * 1.25 + sun * 0.34;
  // Light reaches cloth from the street and, in a lit room, through it from behind.
  let hung = cloth * (front * day + lamp * power * night * 0.62 + vec3f(0.020,0.026,0.048) * night);
  let pleat = 0.80 + 0.20 * sin(near.x * size.x * 4.3 + 2.0 * sin(near.y * 5.0 + seed));
  let kind = h1;
  if (kind < 0.30) {
    // Sheers drawn to either side, held back lower down.
    let wide = 0.20 + 0.13 * h2 + 0.10 * smoothstep(0.35, 1.0, near.y);
    room = mix(room, hung * pleat, 0.86 * (1.0 - smoothstep(wide - 0.015, wide + 0.015, edge)));
  } else if (kind < 0.54) {
    // A roller blind, at the height someone left it.
    let drop = 0.36 + 0.50 * h2;
    let hem = 1.0 - smoothstep(0.0, 0.016, abs(near.y - drop));
    room = mix(room, hung * (0.94 - 0.35 * hem), step(drop, near.y) * 0.96);
    room *= 1.0 - 0.45 * (1.0 - smoothstep(0.0, 0.09, drop - near.y)) * step(near.y, drop);
  } else if (kind < 0.68) {
    // Slats, half open.
    let slat = near.y * size.y * 1.15;
    let seen = smoothstep(0.9, 0.35, 1.15 * i.curClip.w * u.tanHalf * 0.0019);
    let bar = mix(0.62, smoothstep(0.32, 0.44, abs(fract(slat) - 0.5) * 2.0), seen);
    room = mix(room, hung * 0.9, bar * step(0.30 * step(0.6, h2), near.y));
  } else if (kind < 0.80) {
    // Curtains closed but for a gap.
    let part = abs(near.x - 0.42 - 0.16 * h2);
    room = mix(hung * pleat * 0.92, room, 1.0 - smoothstep(0.03, 0.05, part));
  } else {
    // A bare pane with a plant or a jar on the sill.
    let pot = (near - vec2f(0.28 + 0.44 * h2, 0.0)) * size;
    // Five leaves fanned from the pot, the middle ones tallest.
    var leaf = 9.0;
    var tip = 0.0;
    for (var k = 0; k < 5; k++) {
      let turn = (f32(k) - 2.0) * 0.48 + 0.2 * (shopHash(seed + f32(k)) - 0.5);
      let stem = vec2f(sin(turn), cos(turn));
      let q = pot - vec2f(0.0, 2.2);
      let along = dot(q, stem) / (5.6 - 1.1 * abs(f32(k) - 2.0));
      let across = abs(dot(q, vec2f(stem.y, -stem.x)));
      let edgeAt = across - 0.95 * sqrt(max(along * (1.0 - along) * 4.0, 0.0));
      if (along > 0.0 && along < 1.0 && edgeAt < leaf) { leaf = edgeAt; tip = along - 0.35 * step(across, 0.14); }
    }
    if (leaf < 0.0) { room = mix(vec3f(0.06,0.15,0.05), vec3f(0.24,0.42,0.13), tip) * (front * day * 1.2 + glow * 0.35 + vec3f(0.012) * night); }
    if (pot.y < 2.5 && abs(pot.x) < 1.5 - 0.15 * pot.y) { room = vec3f(0.50,0.19,0.09) * (front * day + glow * 0.4 + vec3f(0.012) * night); }
  }
  room *= 0.62 + 0.38 * smoothstep(0.0, 3.2, size.y - at.y);

  // The street in the pane. The roofs opposite move across neighbouring sashes together.
  let r = reflect(ray, i.norm);
  let az = dot(r.xz, right.xz);
  let pitch = 9.0 * az;
  let house = shopHash(floor(pitch) + 3.0);
  let roof = 0.05 + house * 0.30;
  let open = smoothstep(roof - 0.012, roof + 0.012, r.y);
  let front2 = fract(pitch * 3.0) < 0.5 && fract(r.y * 13.0) < 0.55;
  let opposite = mix(vec3f(0.30,0.24,0.18), vec3f(0.22,0.25,0.27), house) * select(1.0, 0.42, front2) * (sky * 0.9);
  let haze = dot(sky, vec3f(0.2126,0.7152,0.0722));
  // The pane mirrors the clear sky and its clouds, not the grey light they add up to.
  let puff = smoothstep(0.15, 0.75, sin(az * 5.0 + 1.3 * sin(r.y * 7.0)) * sin(r.y * 9.0 + az * 3.0 + 0.8));
  let clear = mix(vec3f(0.92, 1.05, 1.16), vec3f(0.34, 0.70, 1.30), smoothstep(0.05, 0.75, r.y)) * 1.9;
  let above = haze * mix(clear, vec3f(2.5, 2.5, 2.45), puff * 0.7);
  let cosine = clamp(-dot(ray, i.norm), 0.0, 1.0);
  let grazing = pow(1.0 - cosine, 5.0);
  let mirror = mix(0.17, 0.80, grazing) * (1.0 - select(0.0, 0.75, lit) * night);
  // Old glass is never flat: each pane leans its own way.
  let sheen = 1.0 + 0.16 * (shopHash(seed + step(0.48, uv.y) * 5.0) - 0.5);
  var glass = mix(room, mix(opposite, above, open) * sheen, mirror);
  if (!lit) { glass += night * vec3f(0.006,0.010,0.026) * (0.5 + open); }
  // The sash stands proud of the pane: its own shade along the head and the stiles.
  return glass * (0.50 + 0.50 * smoothstep(0.0, 1.2, border));
}
`
