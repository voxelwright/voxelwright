// Close detail along the real wall and the angled cheeks of projecting bays.
// The voxel foundations, window lights, roofs and broad shadows remain in the march.
export const STREET_TRIM = /* wgsl */ `
fn streetTrim(i: Out, mat: f32) -> vec3f {
  let uv = i.uv;
  let w = i.uvRect.x;
  let seed = i.uvRect.y;
  let height = i.uvRect.z;
  let pane = i.uvRect.w;
  let day = u.day;
  let night = 1.0 - day;
  let sun = u.direct * max(0.0, dot(i.norm,u.sun));
  let sky = mix(vec3f(0.32,0.35,0.42), vec3f(0.75,0.76,0.78), day);
  let trim = mix(vec3f(1.0,0.90,0.74), vec3f(0.84,0.91,0.93), (seed%4.0)*0.24) *
    (sky + sun * vec3f(0.94,0.78,0.54) * (1.0-u.dull*0.72));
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
    let bounce = 0.88 + 0.18*i.norm.z - 0.14*i.norm.x;
    let light = vec3f(0.20,0.24,0.33)*night + day*bounce+sun*0.87;
    return i.uvRect.yzw * light * occlusion * board * corner;
  }
  if (mat == 25.0) {
    // Panelled carriage door, clerestory lights and a recessed handle.
    let teak = mix(vec3f(0.37,0.095,0.037),vec3f(0.048,0.161,0.185),seed%2.0) *
      (sky + day * 0.30 + sun * 0.79);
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
    return trim * (0.34 + 0.10 * ashlar) * select(1.0,0.56,joint < 0.025 || fract(y/3.5)<0.073);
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
      (vec3f(0.083,0.113,0.21)*night + vec3f(0.71*day+0.37*sun));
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
    let teak = vec3f(0.31,0.092,0.034) * (sky + 0.45 * day);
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
  let r = reflect(ray,i.norm);
  let band = fract(dot(r.xz, vec2f(2.6,4.7)) + seed * 0.011);
  let horizon = smoothstep(-0.08,0.45,r.y + 0.24*v - 0.12);
  let view = mix(vec3f(0.012,0.031,0.045), vec3f(0.051,0.154,0.255), horizon);
  let shade = shopHash(seed);
  var glass = view * (0.45 + shade * 0.85) * (0.76 + band * 0.45);
  // Sky broken by the roofline opposite. The reflection moves across the
  // panes together, while roller shades and curtains belong to each room.
  let az = dot(r.xz, vec2f(i.norm.z,-i.norm.x));
  let pitch = 12.0 * az;
  let neighbour = shopHash(floor(pitch));
  let roof = 0.02 + neighbour * 0.29;
  let shadowLine = smoothstep(roof - 0.014, roof + 0.014, r.y);
  let reflected = fract(pitch * 3.0) < 0.58 && fract(r.y * 15.0) < 0.62;
  let paint = mix(vec3f(0.045,0.095,0.13),vec3f(0.085,0.091,0.102),neighbour);
  glass = mix(glass * 0.67 + paint * select(0.73,0.25,reflected),glass,shadowLine);
  if (shade > 0.61 && v > 1.15 - shade * 0.50) {
    glass += trim * (0.20 + 0.04 * fract(y*1.4));
  }
  let curtain = 1.0 - smoothstep(0.15,0.25,edge);
  if (shade < 0.27) { glass += vec3f(0.064,0.047,0.033) * curtain; }
  let lit = pane >= 249.0 && pane <= 253.0;
  let glow = mix(vec3f(1.38,0.58,0.119), vec3f(0.26,0.47,0.7), select(0.0,1.0,pane == 253.0));
  let linen = curtain * (0.25 + 0.19 * sin(uv.x * 61.0));
  let wall = 0.53 + 0.24 * v + 0.27 * smoothstep(0.03,0.3,edge);
  var room = glow * (0.36 + shade * 0.86) * wall * (1.0 - linen);
  if (shade < 0.45) {
    let drape = 1.0 - smoothstep(0.21,0.25,edge-0.15*v);
    room *= 1.0 - drape * (0.58 + 0.1 * sin(uv.x*49.0));
  } else if (v < 0.19 + 0.17 * shade && uv.x > 0.28 + 0.38 * shade) {
    room *= 0.27;
  }
  if (pane == 249.0) {room *= vec3f(0.62,0.55,0.5);}
  if (pane == 252.0) {room *= vec3f(1.10,1.6,2.05);}
  if (shade > 0.61 && v > 1.15 - shade * 0.50) { room *= 0.27 + 0.16 * fract(y*1.4); }
  let light = (uv - vec2f(0.25 + shade * 0.5,0.66)) * vec2f(w,height);
  room += glow * 0.7 / (1.0 + dot(light,light) * 0.39);
  let shadow = 0.53 + 0.47 * smoothstep(casing, casing+1.12,border);
  return mix(glass,select(view * 0.17,room,lit),night) * shadow;
}
`
