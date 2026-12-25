// How the surfaces of a modelled character answer light (#2498). A pack that names what each vertex is made of
// (character-format.ts SURFACES) is shaded from the table below: one row a surface, nothing about a particular person,
// skin tone or garment. Painted packs, which name nothing, never reach this code.
import { SURFACES } from './character-format.ts'
import { STYLE_C } from './style.ts'

export type SurfaceKind = 'skin' | 'eye' | 'hair' | 'cloth' | 'hard'
export const SURFACE_KINDS: readonly SurfaceKind[] = ['skin', 'eye', 'hair', 'cloth', 'hard']

export interface SurfaceLook {
  readonly kind: SurfaceKind
  /** Reflectance looking straight at it: 0.028 for skin, about 0.04 to 0.05 for fibres and polymers. */
  readonly f0: number
  /** Share of the noon sun it takes. The world's sun is set for stone and paint; at full strength a face burns white. */
  readonly sun: number
  /** How far light reaches past the edge of the lit side, as loose fibres scatter it. */
  readonly wrap: number
  /** Soft daylight thrown back from the street into the shaded side. */
  readonly fill: number
  /** Cloth: strength of the fibre fuzz. Skin: share of the tight oily highlight. Hair: strength of the strand highlight. */
  readonly sheen: number
  /** Spread of that second highlight: low is a thin line of light, high a velvet edge. */
  readonly sheenRough: number
  /** Sky caught at grazing angles, which draws the silhouette against the street. */
  readonly rim: number
  /** How much darker water makes it, and how rough it is when wet: water stands on nylon and soaks into jersey, and skin sheds it (`wetRough`). */
  readonly wet: readonly [dark: number, rough: number]
}

/** One row for every name in SURFACES but 'none'. */
export const SURFACE_LOOKS: Readonly<Record<string, SurfaceLook>> = {
  skin: { kind: 'skin', f0: 0.028, sun: 0.56, wrap: 0, fill: 0.20, sheen: 0.30, sheenRough: 0.55, rim: 0.35, wet: [0.05, 0.58] },
  eye: { kind: 'eye', f0: 0.030, sun: 0.52, wrap: 0.25, fill: 0.16, sheen: 0, sheenRough: 0.1, rim: 0, wet: [0, 0.1] },
  hair: { kind: 'hair', f0: 0.046, sun: 0.70, wrap: 0.35, fill: 0.12, sheen: 1, sheenRough: 0.32, rim: 0.7, wet: [0.35, 0.4] },
  nylon: { kind: 'cloth', f0: 0.042, sun: 0.84, wrap: 0.05, fill: 0.07, sheen: 0.16, sheenRough: 0.45, rim: 1, wet: [0.14, 0.24] },
  cotton: { kind: 'cloth', f0: 0.030, sun: 0.74, wrap: 0.20, fill: 0.09, sheen: 0.42, sheenRough: 0.75, rim: 0.55, wet: [0.42, 0.52] },
  rib: { kind: 'cloth', f0: 0.030, sun: 0.80, wrap: 0.24, fill: 0.09, sheen: 0.50, sheenRough: 0.8, rim: 0.6, wet: [0.38, 0.55] },
  cargo: { kind: 'cloth', f0: 0.036, sun: 0.84, wrap: 0.12, fill: 0.08, sheen: 0.28, sheenRough: 0.6, rim: 0.6, wet: [0.36, 0.48] },
  rubber: { kind: 'hard', f0: 0.040, sun: 0.78, wrap: 0.04, fill: 0.06, sheen: 0, sheenRough: 0.5, rim: 0.5, wet: [0.1, 0.22] },
  metal: { kind: 'hard', f0: 0.050, sun: 0.90, wrap: 0, fill: 0.02, sheen: 0, sheenRough: 0.5, rim: 0.4, wet: [0, 0.2] },
  leather: { kind: 'hard', f0: 0.045, sun: 0.78, wrap: 0.05, fill: 0.07, sheen: 0.06, sheenRough: 0.5, rim: 0.6, wet: [0.1, 0.22] },
  lace: { kind: 'cloth', f0: 0.032, sun: 0.74, wrap: 0.15, fill: 0.08, sheen: 0.30, sheenRough: 0.7, rim: 0.4, wet: [0.42, 0.52] },
  cornea: { kind: 'eye', f0: 0.030, sun: 0.52, wrap: 0.25, fill: 0.16, sheen: 0, sheenRough: 0.1, rim: 0, wet: [0, 0.1] },
  lash: { kind: 'hair', f0: 0.046, sun: 0.70, wrap: 0.35, fill: 0.06, sheen: 0, sheenRough: 0.3, rim: 0, wet: [0, 0.4] },
}

const f = (n: number) => n.toFixed(4)
const NONE: SurfaceLook = { kind: 'hard', f0: 0.04, sun: 1, wrap: 0, fill: 0, sheen: 0, sheenRough: 0.5, rim: 0, wet: [0, 0.2] }
const rows = SURFACES.map((name) => SURFACE_LOOKS[name] ?? NONE)

/** Needs GLOBALS, LIGHT, `character_eval`, `skinTable` and `texSampler` in scope (characters-wgsl.ts). */
export const CHARACTER_MATERIALS = /* wgsl */ `
${SURFACE_KINDS.map((k, i) => `const KIND_${k.toUpperCase()} = ${i}u;`).join('\n')}
// f0, share of the sun, wrap, fill
const LOOK_A = array<vec4f, ${rows.length}>(${rows.map((r) => `vec4f(${f(r.f0)}, ${f(r.sun)}, ${f(r.wrap)}, ${f(r.fill)})`).join(', ')});
// sheen, its roughness, rim, kind
const LOOK_B = array<vec4f, ${rows.length}>(${rows.map((r) => `vec4f(${f(r.sheen)}, ${f(r.sheenRough)}, ${f(r.rim)}, ${SURFACE_KINDS.indexOf(r.kind)}.0)`).join(', ')});
// darker when wet, roughness when wet
const LOOK_C = array<vec2f, ${rows.length}>(${rows.map((r) => `vec2f(${f(r.wet[0])}, ${f(r.wet[1])})`).join(', ')});

/** The surface under a pixel: 0 where the pack names none, or is a painted one. */
fn surfaceOf(surface: vec4f) -> u32 {
  return select(0u, min(u32(surface.y * 255.0 + 0.5), ${rows.length - 1}u), surface.w < 0.5);
}

/** A fold's own shadow, which no shadow map is fine enough for: the open cone over it against the sun (Chan 2018). */
fn foldShadow(open: f32, nl: f32) -> f32 { return saturate(nl + 2.0 * open * open - 1.0); }
/** A cut-out's cover, to compare with a dither: as wide as one pixel whatever the size, and no thinner far away. */
fn cutCover(alpha: f32, cutoff: f32, perPixel: f32, texels: f32) -> f32 {
  let a = alpha * (1.0 + 0.25 * max(0.0, log2(max(texels, 1e-4))));
  return saturate((a - cutoff) / max(perPixel, 1e-4) + 0.5);
}

/**
 * Grain finer than a pixel breaks a tight highlight into dots that crawl as the body moves. It is read as a wider
 * highlight instead: the variance of the normal over the pixel is added to the lobe's (Tokuyoshi and Kaplanyan 2019).
 */
fn highlightGrain(mapped: vec3f) -> f32 {
  let x = dpdx(mapped);
  let y = dpdy(mapped);
  return min(0.5 * (dot(x, x) + dot(y, y)), 0.18);
}
fn grained(rough: f32, grain: f32) -> f32 { return min(sqrt(sqrt(rough * rough * rough * rough + grain)), 0.98); }

/**
 * How rough a surface is in the rain. Water lies smooth over cloth, nylon and leather and narrows their highlight. Skin's oil
 * throws it off in beads, which only break a highlight up: a wet face is never glossier than the same face dry (#2612).
 */
fn wetRough(kind: u32, rough: f32, wetAt: f32, rain: f32) -> f32 {
  return mix(rough, select(min(rough, wetAt), max(rough, wetAt), kind == KIND_SKIN), rain);
}
/** How much stronger a street lamp shines back off the film of water on a surface. Skin holds no film. */
fn wetGlint(kind: u32, rain: f32) -> f32 { return 1.0 + select(1.2, 0.0, kind == KIND_SKIN) * rain; }

struct Made {
  albedo: vec3f, rough: f32,
  // The mapped normal, and the mesh's own without the map
  n: vec3f, kind: u32,
  gn: vec3f, metal: f32,
  strand: vec3f, thin: f32,
  a: vec4f,
  b: vec4f,
}
struct Lit { diffuse: vec3f, spec: vec3f }

/** GGX with height-correlated Smith visibility, times pi and the incident cosine. */
fn madeGgx(nh: f32, nv: f32, nl: f32, rough: f32) -> f32 {
  let a = max(rough * rough, 0.002);
  let a2 = a * a;
  let d = nh * nh * (a2 - 1.0) + 1.0;
  let vis = 0.5 / max(nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2), 1e-4);
  return min(a2 / max(d * d, 1e-7) * vis, 40.0) * nl;
}
fn scatter(nl: vec3f) -> vec3f {
  let x = (saturate(nl * 0.5 + 0.5) * 63.0 + 0.5) / 64.0;
  return vec3f(textureSampleLevel(skinTable, texSampler, vec2f(x.r, 0.5), 0.0).r,
    textureSampleLevel(skinTable, texSampler, vec2f(x.g, 0.5), 0.0).g,
    textureSampleLevel(skinTable, texSampler, vec2f(x.b, 0.5), 0.0).b);
}
/** The colour a strand passes on: the pigment's hue at full value, so black hair glows brown and red hair red. */
fn strandHue(albedo: vec3f) -> vec3f {
  let peak = max(max(albedo.r, albedo.g), max(albedo.b, 1e-4));
  return mix(vec3f(0.5), albedo / peak, 0.75) * (0.30 + 0.70 * smoothstep(0.0, 0.35, peak));
}

/**
 * What a surface sends to the eye from one light of unit strength at \`l\`. \`seen\` is how much of the light reaches this
 * point; \`sky\` the same without the body's own shadow, for light that comes through an ear or a lock of hair.
 */
fn made(s: Made, l: vec3f, v: vec3f, seen: f32, sky: f32) -> Lit {
  let sum = l + v;
  let h = sum * inverseSqrt(max(dot(sum, sum), 1e-6));
  let nl = dot(s.n, l);
  let lit = saturate(nl);
  let nv = max(dot(s.n, v), 0.001);
  let nh = saturate(dot(s.n, h));
  let fresnel = pow(1.0 - saturate(dot(v, h)), 5.0);
  var out = Lit(vec3f(0.0), vec3f(0.0));
  switch s.kind {
    case KIND_SKIN: {
      // Red light travels furthest under skin: it sees the smooth form and not the pores, bleeds past the edge of the
      // lit side, and reaches into the edge of a shadow.
      let broad = dot(s.gn, l);
      let reach = scatter(mix(vec3f(nl), vec3f(broad), vec3f(0.78, 0.45, 0.20)));
      out.diffuse = reach * vec3f(pow(seen, 0.55), pow(seen, 0.85), seen);
      let through = pow(saturate(dot(v, -normalize(l + s.gn * 0.35))), 3.0) * 0.8 + 0.35 * saturate(0.3 - broad);
      out.diffuse += vec3f(1.0, 0.22, 0.09) * (s.thin * through * sky);
      // Two highlights in one: a broad soft one over the whole face, a tight one from the oil on nose, brow and cheekbone.
      let f = s.a.x + (1.0 - s.a.x) * fresnel;
      let soft = madeGgx(nh, nv, lit, min(s.rough * 1.22, 0.95));
      let tight = madeGgx(nh, nv, lit, max(s.rough * s.b.y, 0.16));
      out.spec = vec3f(f * mix(soft, tight, s.b.x) * seen);
    }
    case KIND_EYE: {
      out.diffuse = vec3f(saturate((dot(s.gn, l) + s.a.z) / (1.0 + s.a.z)) * seen);
      out.spec = vec3f((s.a.x + (1.0 - s.a.x) * fresnel) * madeGgx(nh, nv, lit, s.rough) * seen);
    }
    case KIND_HAIR: {
      let along = dot(s.strand, l);
      let round = sqrt(max(1.0 - along * along, 0.0));
      let around = saturate((nl + s.a.z) / (1.0 + s.a.z));
      let hue = strandHue(s.albedo);
      // Light grazing or passing through the outer strands from behind.
      let back = pow(saturate(dot(-v, l)), 4.0) * (1.0 - nv) * sky;
      out.diffuse = vec3f(around * mix(0.6, 1.0, round) * seen);
      // The scales on a strand tip one highlight towards the root and, inside the strand, a second, coloured one towards the end.
      let th1 = dot(normalize(s.strand - s.n * 0.10), h);
      let th2 = dot(normalize(s.strand + s.n * 0.16), h);
      let power = 2.0 / max(s.b.y * s.b.y * s.b.y, 1e-3);
      let first = pow(sqrt(max(1.0 - th1 * th1, 0.0)), power);
      let second = pow(sqrt(max(1.0 - th2 * th2, 0.0)), power * 0.28);
      let gate = saturate(nl * 2.0 + 0.45) * seen;
      out.spec = (vec3f(first * 0.055) + hue * (second * 0.085)) * (s.b.x * gate) + hue * (back * 0.55 * s.b.x);
    }
    case KIND_CLOTH: {
      out.diffuse = vec3f(saturate((nl + s.a.z) / (1.0 + s.a.z)) * seen);
      let tint = mix(vec3f(1.0), s.albedo / max(max(s.albedo.r, max(s.albedo.g, s.albedo.b)), 0.02), 0.45);
      out.spec = vec3f((s.a.x + (1.0 - s.a.x) * fresnel) * madeGgx(nh, nv, lit, s.rough) * seen)
        + tint * (fn_charlie(nh, nv, lit, s.b.y) * s.b.x * 0.5 * seen);
    }
    default: {
      let f0 = mix(vec3f(s.a.x), s.albedo, s.metal);
      out.diffuse = vec3f(saturate((nl + s.a.z) / (1.0 + s.a.z)) * seen * (1.0 - s.metal));
      out.spec = (f0 + (vec3f(1.0) - f0) * fresnel) * (madeGgx(nh, nv, lit, s.rough) * seen);
    }
  }
  return out;
}

/** The share of the surroundings a rough surface mirrors (LIGHT's envSplit). */
fn skyShare(f0: vec3f, rough: f32, nv: f32) -> vec3f {
  let split = envSplit(rough, nv);
  return f0 * split.x + vec3f(split.y);
}

/** Occlusion as a coloured surface shows it: light bounces between the walls of a crease and comes out in its colour. */
fn creased(albedo: vec3f, open: f32) -> vec3f {
  let a = 2.0404 * albedo - 0.3324;
  let b = -4.7951 * albedo + 0.6417;
  let c = 2.7552 * albedo + 0.6903;
  return max(vec3f(open), ((a * open + b) * open + c) * open);
}

/**
 * A modelled surface in the world's sun and sky, in shade()'s units. \`open\`: 1 out in the open, 0 deep in a crease.
 * \`near\` falls to 0 where the small highlights are finer than a pixel.
 */
fn madeDaylight(s: Made, rd: vec3f, seen: f32, sky: f32, open: f32, near: f32) -> vec3f {
  let v = -rd;
  let nv = max(dot(s.n, v), 0.001);${STYLE_C ? '\n  nightAlbedo = dot(max(s.albedo, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));' : ''}
  let nl = max(dot(s.n, g.sun), 0.0);
  let sun = g.lightSun.rgb * (3.6 * mix(1.0, s.a.y, g.day));
  // Hair and eyes have no folds of cloth or flesh to shade them.
  let folds = select(mix(1.0, foldShadow(open, nl), 0.6), 1.0, s.kind == KIND_HAIR || s.kind == KIND_EYE);
  let lit = made(s, g.sun, v, seen * folds, sky);
  let hidden = saturate(pow(nv + open, exp2(-16.0 * s.rough - 1.0)) - 1.0 + open);
  let crease = creased(s.albedo, open);
  var col = s.albedo * lit.diffuse * sun * mix(vec3f(0.75), vec3f(1.0), crease) + lit.spec * sun * (hidden * near);

  let amb = ambientLight(normalize(mix(s.n, s.gn, 0.4)), nv, g.sun, nl * seen);
  let clear = giOpenness(amb.outdoor, nv);
  let f0 = mix(vec3f(s.a.x), s.albedo, s.metal);
  let edge = 1.0 - nv;
  let f = skyShare(f0, s.rough, nv);
  col += s.albedo * (vec3f(1.0) - f) * (1.0 - s.metal) * amb.irrad * crease;
  col += s.albedo * vec3f(1.05, 0.92, 0.82) * (s.a.w * g.day * clear * (1.0 - nl * seen)) * crease;

  // The street and the sky, seen in the surface.
  let refl = reflect(rd, s.n);
  let zenith = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
  let ground = g.lightFill.rgb * 0.55 + vec3f(0.14, 0.145, 0.155) * (g.lightFill.a * 0.35 + g.lightSun.a * 0.95);
  let above = mix(g.lightFill.rgb, zenith, 1.0 - s.rough * 0.75);
  var street = mix(ground, above, smoothstep(-0.65, 0.65, refl.y));
  // A strand mirrors a whole circle of the street at once, so black hair does not turn blue with the sky.
  if (s.kind == KIND_HAIR) { street = mix(street, vec3f(dot(street, vec3f(0.2126, 0.7152, 0.0722))), 0.7); }
  col += street * (clear * hidden) * f;

  // Where the open sky stands over them: a window of it in the wet of the eye, a band across the hair.
  if (s.kind == KIND_EYE) {
    // Just under the upper lid, a little to the sun's side, where a portrait's catchlight sits.
    let side = vec3f(g.sun.x, 0.0, g.sun.z);
    let window = normalize(v + vec3f(0.0, 0.26, 0.0) + 0.13 * side);
    let white = dot(g.lightFill.rgb, vec3f(0.2126, 0.7152, 0.0722));
    col += mix(g.lightFill.rgb, vec3f(white), 0.7) * (smoothstep(0.990, 0.9965, dot(s.n, window)) * 0.85 * clear * near);
  } else if (s.kind == KIND_HAIR && s.b.x > 0.0) {
    let up = normalize(v + vec3f(0.0, 0.9, 0.0));
    let th = dot(normalize(s.strand + s.n * 0.06), up);
    let band = pow(max(1.0 - th * th, 0.0), 14.0) * saturate(dot(s.n, up));
    col += g.lightFill.rgb * mix(vec3f(0.6), strandHue(s.albedo), 0.5) * (band * 0.10 * s.b.x * clear * hidden * near);
  }
  let night = mix(vec3f(0.23, 0.42, 0.88), g.lightFill.rgb, g.day);
  col += night * (s.b.z * edge * edge * smoothstep(-0.45, 0.65, s.n.y) * clear * open * 0.30);
  return col;
}
`
