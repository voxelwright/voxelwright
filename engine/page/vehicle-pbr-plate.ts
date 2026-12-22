// California license plates as a surface hook (#2326). `in.uv` is a point on the plate in inches (x right, y down); the
// serial, stickers and dirt come from the car's `SculptedPose.plate`, packed by `vehicle-plates.ts`; every letter is one tap
// of the shared signed-distance atlas. Reached through `m.flags.w == 8`, so other surfaces pay one derivative and one test.
import { SCULPTED_OPTICAL_ROLE_CODES } from './sculpted-car-manifest.ts'
import { PLATE_ATLAS } from './vehicle-plate-atlas.ts'
import { PLATE_CORNER_IN, PLATE_HEIGHT_IN, PLATE_WIDTH_IN } from './vehicle-plate-mesh.ts'

/** Where things stand on the plate, in inches from its top left corner; read off photographs of real plates. */
export const PLATE_LAYOUT = Object.freeze({
  serialX: 0.75,
  serialPitch: 1.5,
  serialY: 3.68,
  wordX: 6.17,
  wordY: 1.33,
  siteX: 6.0,
  siteY: 5.44,
  exemptX: 6.0,
  exemptY: 1.18,
  /** Middles of the month and year boxes, and half their size. */
  monthX: 1.405,
  yearX: 10.615,
  boxY: 1.035,
  boxW: 0.825,
  boxH: 0.455,
  holeX: 2.52,
  holeY: 0.6,
  /** The raised bead that stiffens the rim: distance in from the edge, and half its width. */
  bead: 0.26,
  beadW: 0.13,
})

/** Linear colours of the yearly sticker, in the order the state repeats them; 2024 was blue. */
export const PLATE_YEAR_COLOURS: readonly (readonly [number, number, number])[] = [
  [0.035, 0.2, 0.62], // blue
  [0.88, 0.62, 0.02], // yellow
  [0.62, 0.028, 0.03], // red
  [0.07, 0.48, 0.24], // green
  [0.86, 0.24, 0.02], // orange
]
/** The first letters of each month's sticker as three 6-bit atlas characters. */
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
  .map((m) => [...m].reduce((bits, c, i) => bits | PLATE_ATLAS.chars.indexOf(c) << (6 * i), 0))

const f = (n: number): string => (Number.isInteger(n) ? n.toFixed(1) : String(n))
const { die, sans, word, site, exempt, spread, width, height } = PLATE_ATLAS
const L = PLATE_LAYOUT
const DIE_COLS = die.cols
const centre = (c: { x: number; y: number; w: number; h: number }): string => `vec2f(${f(c.x + c.w / 2)}, ${f(c.y + c.h / 2)})`
const half = (c: { w: number; h: number }): string => `vec2f(${f(c.w / 2 - 1)}, ${f(c.h / 2 - 1)})`
const monthTable = MONTHS.map((bits) => `${bits}u`).join(', ')
const yearTable = PLATE_YEAR_COLOURS.map((c) => `vec3f(${c.map(f).join(', ')})`).join(', ')

export const VEHICLE_PBR_PLATE_WGSL = /* wgsl */ `
const PLATE_ROLE: f32 = ${f(SCULPTED_OPTICAL_ROLE_CODES.license_plate)};
const PLATE_MONTHS = array<u32, 12>(${monthTable});
const PLATE_YEARS = array<vec3f, 5>(${yearTable});

fn plateHash(a: f32, b: f32) -> f32 {
  return fract(sin(a * 12.9898 + b * 78.233 + 4.1) * 43758.5453);
}

fn plateDie(i: u32) -> vec2f {
  return vec2f(f32(i % ${DIE_COLS}u) * ${f(die.w)} + ${f(die.w / 2)}, f32(i / ${DIE_COLS}u) * ${f(die.h)} + ${f(die.h / 2)});
}

fn plateSans(i: u32) -> vec2f {
  return vec2f(f32(min(i, 35u)) * ${f(sans.w)} + ${f(sans.w / 2)}, ${f(sans.y + sans.h / 2)});
}

/** Distance inside the rim of the plate (inches), and the way out. */
fn plateRim(p: vec2f) -> vec3f {
  let c = p - vec2f(${f(PLATE_WIDTH_IN / 2)}, ${f(PLATE_HEIGHT_IN / 2)});
  let q = abs(c) - vec2f(${f(PLATE_WIDTH_IN / 2 - PLATE_CORNER_IN)}, ${f(PLATE_HEIGHT_IN / 2 - PLATE_CORNER_IN)});
  let o = max(q, vec2f(0.0));
  let len = length(o);
  let d = len + min(max(q.x, q.y), 0.0) - ${f(PLATE_CORNER_IN)};
  let axis = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), q.x > q.y);
  let dir = select(axis, o / max(len, 1e-4), len > 1e-4) * select(vec2f(-1.0), vec2f(1.0), c >= vec2f(0.0));
  return vec3f(-d, dir);
}

fn vehiclePbrPlateSurface(in: SculptedV, m: SculptedMaterial, surf: SculptedSurface, bulbs: vec4f) -> SculptedSurface {
  let dx = dpdx(in.uv);
  let dy = dpdy(in.uv);
  var out = surf;
  if (m.flags.w == PLATE_ROLE) {
    let car = sculptedPose[in.car].plate;
    let p = in.uv;
    let packed = vec3u(car.xyz);
    let exemptPlate = ((packed.y >> 18u) & 1u) == 1u;
    let stickers = m.extra1.x < 0.5 && !exemptPlate;
    let seed = f32(packed.z >> 10u);
    let dirt = clamp(car.w - 1.0, 0.0, 1.0);
    // One pixel in inches: the wide way for filtering colour, so a plate seen edge-on does not sparkle.
    let px = max(sqrt(max(dot(dx, dx), dot(dy, dy))), 1e-4);

    let sheet = m.albedo.rgb;
    let red = vec3f(0.47, 0.016, 0.024);
    let navy = vec3f(0.010, 0.010, 0.085);
    var base = sheet;
    var rough = surf.rough;
    var metal = 0.0;
    var slope = vec2f(0.0);

    // What stands at this point: an atlas middle, the offset from it in atlas texels, and the ink it is printed in.
    var cell = vec2f(-1.0);
    var reach = vec2f(1.0);
    var off = vec2f(0.0);
    var k = vec2f(1.0);
    var ink = red;
    var serial = false;

    let slot = clamp(floor((p.x - ${f(L.serialX)}) / ${f(L.serialPitch)}), 0.0, 6.0);
    let month = p.x < 6.0;
    // Stuck on by hand: each sits a little crooked.
    let which = select(1.0, 0.0, month);
    let nudge = vec2f(plateHash(seed, which + 1.0), plateHash(seed, which + 3.0)) - 0.5;
    let tilt = (plateHash(seed, which + 5.0) - 0.5) * 0.09;
    let boxAt = vec2f(select(${f(L.yearX)}, ${f(L.monthX)}, month), ${f(L.boxY)});
    let q0 = p - boxAt - select(vec2f(0.0), nudge * vec2f(0.10, 0.08), stickers);
    let q = select(q0, vec2f(q0.x + q0.y * tilt, q0.y - q0.x * tilt), stickers);
    let boxD = max(abs(q.x) - ${f(L.boxW)}, abs(q.y) - ${f(L.boxH)});
    let onSticker = stickers && boxD < px * 0.5;

    if (onSticker) {
      let year = (packed.z >> 4u) & 63u;
      let paper = select(PLATE_YEARS[(year + 1u) % 5u], vec3f(0.74, 0.74, 0.75), month);
      let edge = clamp(0.5 - boxD / px, 0.0, 1.0);
      base = mix(sheet, paper * (1.0 - 0.10 * plateHash(seed, 9.0)), edge);
      rough = 0.30;
      ink = select(vec3f(0.012), vec3f(0.035, 0.030, 0.36), month);
      reach = ${half(sans)};
      if (month) {
        let i = clamp(floor(q.x / 0.5 + 1.5), 0.0, 2.0);
        k = vec2f(1.22, 1.0) * ${f(sans.scale)};
        cell = plateSans((PLATE_MONTHS[clamp(packed.z & 15u, 1u, 12u) - 1u] >> (6u * u32(i))) & 63u);
        off = (q - vec2f((i - 1.0) * 0.5, 0.0)) * k;
      } else if (q.y < 0.14 && q.x > -0.48) {
        // The year.
        let i = clamp(floor((q.x + 0.43) / 0.265), 0.0, 3.0);
        k = vec2f(1.92, 1.72) * ${f(sans.scale)};
        let digit = select(select(year % 10u, year / 10u, i < 2.5), select(0u, 2u, i < 0.5), i < 1.5);
        cell = plateSans(digit);
        off = (q - vec2f(-0.2975 + i * 0.265, -0.08)) * k;
      } else if (q.y < 0.14) {
        // "CA", one letter over the other.
        let low = q.y > -0.08;
        k = vec2f(5.2) * ${f(sans.scale)};
        cell = plateSans(select(12u, 10u, low));
        off = (q - vec2f(-0.62, select(-0.17, 0.01, low))) * k;
      } else {
        // The sticker's own number: a letter, then seven digits.
        let i = clamp(floor((q.x + 0.66) / 0.165), 0.0, 7.0);
        k = vec2f(4.6, 4.2) * ${f(sans.scale)};
        cell = plateSans(select(u32(plateHash(seed, i + 20.0) * 9.99), 10u + u32(plateHash(seed, 20.0) * 25.99), i < 0.5));
        off = (q - vec2f(-0.5775 + i * 0.165, 0.28)) * k;
      }
    } else if (!exemptPlate && boxD < 0.0) {
      // The empty boxes say what goes in them: MO and YR.
      let i = select(0.0, 1.0, q.x > 0.0);
      k = vec2f(3.7, 5.0) * ${f(sans.scale)};
      cell = plateSans(select(select(34u, 27u, i > 0.5), select(22u, 24u, i > 0.5), month));
      reach = ${half(sans)};
      off = (q - vec2f((i - 0.5) * 0.24, 0.0)) * k;
    } else if (p.y > 2.18 && p.y < 5.18) {
      let i = u32(slot);
      let code = select((packed.y >> (6u * (max(i, 4u) - 4u))) & 63u, (packed.x >> (6u * i)) & 63u, i < 4u);
      k = vec2f(${f(die.scale)});
      cell = plateDie(code);
      reach = ${half(die)};
      off = (p - vec2f(${f(L.serialX + L.serialPitch / 2)} + slot * ${f(L.serialPitch)}, ${f(L.serialY)})) * k;
      ink = navy;
      serial = true;
    } else if (p.y >= 5.18) {
      k = vec2f(${f(site.scale)});
      cell = ${centre(site)};
      // An exempt plate has no web address under its number.
      reach = select(${half(site)}, vec2f(0.0), exemptPlate);
      off = (p - vec2f(${f(L.siteX)}, ${f(L.siteY)})) * k;
    } else {
      k = vec2f(${f(word.scale)});
      cell = select(${centre(word)}, ${centre(exempt)}, exemptPlate);
      reach = select(${half(word)}, ${half(exempt)}, exemptPlate);
      off = (p - select(vec2f(${f(L.wordX)}, ${f(L.wordY)}), vec2f(${f(L.exemptX)}, ${f(L.exemptY)}), exemptPlate)) * k;
    }

    if (all(abs(off) < reach)) {
      let size = vec2f(${f(width)}, ${f(height)});
      let gx = dx * k / size;
      let gy = dy * k / size;
      let at = (cell + off) / size;
      let texels = px * max(k.x, k.y);
      let v = textureSampleGrad(albedoTex, albedoSampler, at, gx, gy).r;
      let d = (v - 0.5) * ${f(spread * 2)};
      var cover = clamp(d / max(texels, 0.7) + 0.5, 0.0, 1.0);
      // Past the last mip a letter is smaller than a texel: settle on the tint a reader would see from there.
      cover = mix(cover, 0.30, smoothstep(0.40, 1.1, px));
      if (serial && px < 0.12) {
        // The die pushes the letter up; the sheet leans on a shoulder just outside the ink.
        let e = 1.25 / size;
        let g = vec2f(
          textureSampleGrad(albedoTex, albedoSampler, at + vec2f(e.x, 0.0), gx, gy).r - textureSampleGrad(albedoTex, albedoSampler, at - vec2f(e.x, 0.0), gx, gy).r,
          textureSampleGrad(albedoTex, albedoSampler, at + vec2f(0.0, e.y), gx, gy).r - textureSampleGrad(albedoTex, albedoSampler, at - vec2f(0.0, e.y), gx, gy).r,
        );
        let wall = smoothstep(-4.6, -1.8, d) * (1.0 - smoothstep(-0.4, 1.8, d));
        slope += g / max(length(g), 0.02) * wall * 0.85 * (1.0 - smoothstep(0.05, 0.12, px));
      }
      base = mix(base, ink, cover);
      rough = mix(rough, 0.42, cover);
    }

    // A front plate keeps the two printed boxes no sticker ever goes on.
    if (!stickers && !exemptPlate && p.y < 2.0) {
      let line = clamp((0.022 - abs(boxD)) / px + 0.5, 0.0, 1.0) * min(1.0, 0.045 / px);
      base = mix(base, red, line);
    }

    // The rim's bead.
    let rim = plateRim(p);
    let bead = (rim.x - ${f(L.bead)}) / ${f(L.beadW)};
    slope += rim.yz * sin(clamp(bead, -1.0, 1.0) * PI) * 0.42 * (1.0 - smoothstep(0.08, 0.3, px));

    // Two screws hold it at the top; some cars have all four, and an empty hole shows the holder.
    let s = p - vec2f(select(${f(PLATE_WIDTH_IN - L.holeX)}, ${f(L.holeX)}, p.x < 6.0), select(${f(PLATE_HEIGHT_IN - L.holeY)}, ${f(L.holeY)}, p.y < 3.0));
    let r = length(s);
    if (r < 0.3) {
      let screwed = p.y < 3.0 || plateHash(seed, 11.0) < 0.45;
      let disc = clamp((select(0.13, 0.205, screwed) - r) / px + 0.5, 0.0, 1.0);
      if (screwed) {
        // Each stopped at its own turn.
        let a = plateHash(seed, 13.0 + select(1.0, 0.0, p.x < 6.0) + select(2.0, 0.0, p.y < 3.0)) * 1.57;
        let c = abs(vec2f(s.x * cos(a) + s.y * sin(a), s.y * cos(a) - s.x * sin(a)));
        let recess = max(min(c.x, c.y) - 0.022, max(c.x, c.y) - 0.12);
        let cut = clamp(0.5 - recess / px, 0.0, 1.0);
        let black = plateHash(seed, 12.0) < 0.3;
        let head = select(vec3f(0.50, 0.50, 0.49), vec3f(0.02), black);
        base = mix(base, head * (1.0 - 0.85 * cut), disc);
        metal = select(1.0, 0.0, black) * disc;
        rough = mix(rough, 0.34, disc);
        slope = mix(slope, s * -2.6, disc);
      } else {
        base = mix(base, vec3f(0.015), disc);
      }
      // The head throws a thin shadow on the sheet round it.
      base *= 1.0 - 0.35 * (1.0 - disc) * (1.0 - smoothstep(0.0, 0.07, r - 0.205)) * select(0.0, 1.0, screwed);
    }

    // Road film: heavier low down and against the rim and the shoulders of the letters.
    let grime = plateHash(floor(p.x * 9.0), floor(p.y * 9.0) + seed);
    let film = dirt * (0.35 + 0.65 * smoothstep(1.0, 6.0, p.y) + 0.5 * (1.0 - smoothstep(0.1, 0.6, rim.x))) * (0.86 + 0.14 * grime * (1.0 - smoothstep(0.03, 0.1, px)));
    base = mix(base, vec3f(0.17, 0.145, 0.115), clamp(film, 0.0, 0.8) * 0.55);
    rough = mix(rough, 0.78, clamp(film, 0.0, 1.0));

    // Lean the lit normal along the plate's own axes; 'slope' is height gained per inch right and down.
    // A crushed plate's tangent can fall onto its normal; then the sheet is lit flat.
    let along = in.tangent.xyz - surf.n * dot(surf.n, in.tangent.xyz);
    let alongLen = length(along);
    let t = along / max(alongLen, 1e-4) * step(1e-4, alongLen);
    let b = cross(surf.n, t) * in.tangent.w;
    out.n = normalize(surf.n - t * slope.x - b * slope.y);
    out.base = vec4f(base, 1.0);
    out.rough = clamp(rough, 0.055, 1.0);
    out.metal = metal;
    out.coat = m.mr.z * (1.0 - clamp(film, 0.0, 1.0)) * (1.0 - metal);
    out.f0 = mix(vec3f(out.spec), base, metal);
    // The rear plate has its own two small lamps above it, lit with the headlamps.
    if (m.extra1.x < 0.5) {
      let a = p - vec2f(3.2, -0.9);
      let c = p - vec2f(8.8, -0.9);
      let pool = 1.0 / (1.0 + dot(a, a) * 0.16) + 1.0 / (1.0 + dot(c, c) * 0.16);
      out.emissive = base * (1.0 - metal) * vec3f(1.0, 0.90, 0.74) * pool * clamp(bulbs.x, 0.0, 1.0) * litNightWeight() * 0.35;
    }
  }
  return out;
}
`
