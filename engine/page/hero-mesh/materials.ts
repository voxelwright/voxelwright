import { readHalf, type V3, type V4 } from "./format.ts"
// Hero vehicle OEM materials, paint layer tables, instance flags, and WGSL material helpers (#1500).

export interface OemMaterialPacked {
  readonly baseColor: V3
  readonly roughness: number
  readonly opticalLength: number
  readonly coatRoughness: number
  readonly metalCoat: number
  readonly flopRG: number
  readonly flopBPower: number
  readonly tintRG: number
  readonly tintBIridescence: number
  readonly iorAnisotropy: number
}

export interface OemMaterial {
  readonly baseColor: V3
  readonly metallic: number
  readonly roughness: number
  readonly coatWeight: number
  readonly coatRoughness: number
  readonly flopColor: V3
  readonly flopPower: number
  readonly coatTint: V3
  readonly iridescence: number
  readonly iridescenceThicknessNm: number
  readonly iridescenceIor: number
  readonly anisotropy: number
  readonly gratingPeriodNm: number
}

export const OEM_MATERIALS_PACKED = [
  // [0] Fine flake (irid_flake_paint1_fine)
  { baseColor: [0.06937244, 0.07987791, 0.084306665], roughness: 0.5647695, opticalLength: -642.92896, coatRoughness: 0.12215141, metalCoat: 0x3bbb3c00, flopRG: 0x2d1d2c71, flopBPower: 0x3c002d65, tintRG: 0x3c003c00, tintBIridescence: 0x3c003c00, iorAnisotropy: 0x00003ce6 },
  // [1] Pearl flake (irid_flake_paint2)
  { baseColor: [0.29474327, 0.25271955, 0.22069892], roughness: 0.58362573, opticalLength: -631.6051, coatRoughness: 0.18090585, metalCoat: 0x3c003c00, flopRG: 0x340b34b7, flopBPower: 0x3c003310, tintRG: 0x3c003c00, tintBIridescence: 0x3c003c00, iorAnisotropy: 0x00004066 },
  // [2] Military green wrap (cm_military_green)
  { baseColor: [0.13772994, 0.1051301, 0.26482302], roughness: 0.8844984, opticalLength: 400.0, coatRoughness: 0.3312119, metalCoat: 0x3b100000, flopRG: 0x2eba3068, flopBPower: 0x3c00343d, tintRG: 0x38bb35d5, tintBIridescence: 0x0000339f, iorAnisotropy: 0x00003e00 },
  // [3] Brushed alloy (aniso_brushed_aluminium_1)
  { baseColor: [0.985822, 0.98200816, 0.939524], roughness: 0.17416704, opticalLength: 400.0, coatRoughness: 0.40363684, metalCoat: 0x398d3b6a, flopRG: 0x377f37af, flopBPower: 0x387e376e, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x3b6e3e00 },
  // [4] Solid gloss
  { baseColor: [0.28685722, 0.013863142, 0.009200673], roughness: 0.16204336, opticalLength: 400.0, coatRoughness: 0.1582081, metalCoat: 0x2cd70000, flopRG: 0x23193497, flopBPower: 0x3c0020b6, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [5] Bright brushed pearl chrome (kidney surrounds, badge rings, exhaust tips)
  { baseColor: [0.92, 0.93, 0.95], roughness: 0.16, opticalLength: 400.0, coatRoughness: 0.18, metalCoat: 0x00003c00, flopRG: 0x384a3844, flopBPower: 0x3c003853, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [6] Tire rubber
  { baseColor: [0.024, 0.022, 0.021], roughness: 0.82, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x25a22625, flopBPower: 0x3c002560, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [7] Black trim
  { baseColor: [0.032, 0.032, 0.032], roughness: 0.65, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x28192819, flopBPower: 0x3c002819, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [8] Cabin liner
  { baseColor: [0.016, 0.014, 0.012], roughness: 0.96, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x232b2419, flopBPower: 0x3c002225, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [9] Glass reflection
  { baseColor: [0.0, 0.0, 0.0], roughness: 0.07, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x00000000, flopBPower: 0x3c000000, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [10] Matte wrap (#1359): no clearcoat, no metal, broad rough highlight. Flop equals base, so a tint carries through.
  { baseColor: [0.2, 0.2, 0.2], roughness: 0.78, opticalLength: 400.0, coatRoughness: 0.6, metalCoat: 0x00000000, flopRG: 0x32663266, flopBPower: 0x3c003266, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
] as const satisfies readonly OemMaterialPacked[]

function unpackOemMaterial(m: OemMaterialPacked): OemMaterial {
  const u2 = (w: number): readonly [number, number] => [readHalf(w & 0xffff), readHalf((w >>> 16) & 0xffff)]
  const [metallic, coatWeight] = u2(m.metalCoat)
  const [flopR, flopG] = u2(m.flopRG)
  const [flopB, flopPower] = u2(m.flopBPower)
  const [tintR, tintG] = u2(m.tintRG)
  const [tintB, iridescence] = u2(m.tintBIridescence)
  const [iridescenceIor, anisotropy] = u2(m.iorAnisotropy)
  return {
    baseColor: m.baseColor,
    metallic,
    roughness: m.roughness,
    coatWeight,
    coatRoughness: m.coatRoughness,
    flopColor: [flopR, flopG, flopB],
    flopPower,
    coatTint: [tintR, tintG, tintB],
    iridescence,
    iridescenceThicknessNm: Math.max(m.opticalLength, 0),
    iridescenceIor,
    anisotropy,
    gratingPeriodNm: Math.max(-m.opticalLength, 0),
  }
}

export const OEM_MATERIALS: readonly OemMaterial[] = OEM_MATERIALS_PACKED.map(unpackOemMaterial)
export const OEM_LAYER_MATERIAL_ID = {
  BODY_PAINT: 4, GLASS: 9, TRIM_MATTE: 7, CHROME_METAL: 5, LAMP: 7, CABIN_SHELL: 8, BADGE_PLATE: 3,
} as const
/** The HMS1 layer byte of each layer, in `OEM_LAYER_MATERIAL_ID`'s order (the shader's `BODY_PAINT`, `GLASS`, …). */
export const HERO_LAYER_ID = Object.fromEntries(Object.keys(OEM_LAYER_MATERIAL_ID).map((name, i) => [name, i])) as
  Record<keyof typeof OEM_LAYER_MATERIAL_ID, number>
export const LAYER_REACTIVE = [.55,.85,.10,.80,.25,.10,.35] as const
export const ALPINE_WHITE: V4 = [.80,.81,.82,1]
export const HAS_PAINT_MATERIAL = 1 << 4
export const PAINT_MATERIAL_SHIFT = 8
export const HAS_PAINT_TINT = 1 << 5
/** Instance mode bit: the drawn mesh is a textured sub-mesh whose atlas holds albedo + roughness. */
export const HAS_ALBEDO_ATLAS = 1 << 6
/** Instance mode bit: GLASS draws in the opaque pass as dark smoked privacy glass (`HeroInstance.opaqueGlass`). */
export const OPAQUE_GLASS = 1 << 7
/** Instance mode bit (#584): a wreck (`HeroInstance.wrecked`), whose bolt-on strobes stay dark as its lamps do. */
export const WRECKED = 1 << 16
/** Instance mode bit: patrol roof lightbar and bolt-on strobes are switched off (e.g. parked patrol car). */
export const STROBES_OFF = 1 << 17
/** Instance mode bit: the drawn mesh is a coarse far skin (`HeroInstance.coarse`), which has one part and uses the livery door box. */
export const COARSE_SKIN = 1 << 18
/** The rear bumper includes untagged exhaust bores. */
export const CENTRE_PIPES = 1 << 19

const hexU32 = (v: number) => `0x${(v >>> 0).toString(16).padStart(8, '0')}u`

export const OEM_MATERIAL_WGSL = /* wgsl */ `
// Catalog storage stride 48 bytes. Unpack once before evaluating lights (tools/hms1/results/oem.wgsl).
struct OemMaterial {
  baseColor: vec3f, roughness: f32,
  opticalLength: f32, coatRoughness: f32, metalCoat: u32, flopRG: u32,
  flopBPower: u32, tintRG: u32, tintBIridescence: u32, iorAnisotropy: u32,
}
struct OemMaterialPreset {
  baseColor: vec3f, metallic: f32, roughness: f32,
  coatWeight: f32, coatRoughness: f32, flopColor: vec3f, flopPower: f32,
  coatTint: vec3f, iridescence: f32, iridescenceThicknessNm: f32,
  iridescenceIor: f32, anisotropy: f32, gratingPeriodNm: f32,
}
fn unpackOem(m: OemMaterial) -> OemMaterialPreset {
  let mc = unpack2x16float(m.metalCoat);
  let bp = unpack2x16float(m.flopBPower);
  let bi = unpack2x16float(m.tintBIridescence);
  let ia = unpack2x16float(m.iorAnisotropy);
  return OemMaterialPreset(m.baseColor, mc.x, m.roughness, mc.y, m.coatRoughness,
    vec3f(unpack2x16float(m.flopRG), bp.x), bp.y,
    vec3f(unpack2x16float(m.tintRG), bi.x), bi.y, max(m.opticalLength, 0.0),
    ia.x, ia.y, max(-m.opticalLength, 0.0));
}
fn oemF(c: f32, f0: vec3f) -> vec3f {
  return f0 + (1.0 - f0) * pow(clamp(1.0 - c, 0.0, 1.0), 5.0);
}
fn oemAxes(r: f32, a: f32) -> vec2f {
  let aspect = sqrt(1.0 - 0.995 * abs(a));
  let axes = r * r * vec2f(1.0 / aspect, aspect);
  return select(axes.yx, axes, a >= 0.0);
}
fn oemGgx(v: vec3f, l: vec3f, h: vec3f, axes: vec2f) -> f32 {
  let slope = vec3f(h.xy / axes, h.z);
  let s = dot(slope, slope);
  let sv = v.z + length(vec3f(v.xy * axes, v.z));
  let sl = l.z + length(vec3f(l.xy * axes, l.z));
  return l.z / (3.14159265 * axes.x * axes.y * s * s * sv * sl);
}
fn oemInterference(opd: f32, ior: f32, f0: vec3f) -> vec3f {
  let w = 0.00628318531 * opd;
  let s = cos(w * vec4f(1.6810, 1.7953, 2.2084, 2.2399))
        * exp(-w * w * vec4f(0.0043278, 0.0093046, 0.0066121, 0.0045282));
  let xyz = vec3f(dot(s.xw, vec2f(0.8463, 0.1537)), s.yz);
  let fringe = vec3f(dot(xyz, vec3f(3.24045, -1.53714, -0.49853)) / 1.20478,
                     dot(xyz, vec3f(-0.96927, 1.87601, 0.04156)) / 0.94830,
                     dot(xyz, vec3f(0.05564, -0.20403, 1.05723)) / 0.90884);
  let r = (ior - 1.0) / (ior + 1.0);
  let n = (1.0 + sqrt(f0)) / (1.0 - sqrt(min(f0, vec3f(0.9999))));
  let amp = (1.0 - r * r) * (n - ior) / (n + ior);
  return clamp(r * r + amp * amp + 2.0 * r * amp * fringe, vec3f(0), vec3f(1));
}
// Local +X follows the tangent of the material, +Z the surface normal.
// For positive v.z and l.z the first three terms are BRDF * N.L. Transmission attenuates flakes below the coat.
struct OemLobes { diffuse: vec3f, specular: vec3f, coat: vec3f, transmission: vec3f }
fn oemReflect(m: OemMaterialPreset, v: vec3f, l: vec3f) -> OemLobes {
  let h = normalize(v + l);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let color = mix(m.baseColor, m.flopColor, pow(1.0 - vh, m.flopPower));
  let f0 = mix(vec3f(0.04), color, m.metallic);
  var f = oemF(vh, f0);
  if (m.iridescence > 0.0) {
    var opd = 2.0 * m.iridescenceThicknessNm * sqrt(m.iridescenceIor * m.iridescenceIor - 1.0 + vh * vh);
    if (m.gratingPeriodNm > 0.0) { opd = 2.0 * m.gratingPeriodNm * vh * length(h.xy); }
    f = mix(f, oemF(vh, oemInterference(opd, m.iridescenceIor, f0)), m.iridescence);
  }
  let specular = oemGgx(v, l, h, oemAxes(m.roughness, m.anisotropy)) * f;
  let diffuse = (1.0 - f) * (1.0 - m.metallic) * color * (l.z / 3.14159265);
  if (m.coatWeight == 0.0) { return OemLobes(diffuse,specular,vec3f(0),vec3f(1)); }
  let dielectric = vec3f(0.04);
  var t = (1.0 - m.coatWeight * oemF(v.z, dielectric)) * (1.0 - m.coatWeight * oemF(l.z, dielectric));
  if (any(m.coatTint != vec3f(1))) {
    let path = 1.5 * inverseSqrt(1.25 + v.z * v.z) + 1.5 * inverseSqrt(1.25 + l.z * l.z);
    t *= pow(max(m.coatTint, vec3f(0.001)), vec3f(path * m.coatWeight));
  }
  let coat = m.coatWeight * oemF(vh, dielectric) * oemGgx(v, l, h, vec2f(m.coatRoughness * m.coatRoughness));
  return OemLobes(t * diffuse,t * specular,coat,t);
}
${Object.keys(OEM_LAYER_MATERIAL_ID).map((name, layer) => `const ${name} = ${layer}u;`).join('\n')}
const OEM_LAYER_MATERIAL_ID = array<u32, 7>(${Object.values(OEM_LAYER_MATERIAL_ID).map(id => `${id}u`).join(',')});
const LAYER_REACTIVE = array<f32, 7>(${LAYER_REACTIVE.join(',')});
const OEM_MATERIALS = array<OemMaterial, ${OEM_MATERIALS_PACKED.length}>(
  ${OEM_MATERIALS_PACKED.map(({ baseColor, roughness, opticalLength, coatRoughness, metalCoat, flopRG, flopBPower, tintRG, tintBIridescence, iorAnisotropy }) =>
    `OemMaterial(vec3f(${baseColor.join(',')}), ${roughness}, ${opticalLength}, ${coatRoughness}, ${hexU32(metalCoat)}, ${hexU32(flopRG)}, ${hexU32(flopBPower)}, ${hexU32(tintRG)}, ${hexU32(tintBIridescence)}, ${hexU32(iorAnisotropy)})`).join(',\n  ')}
);
`

/**
 * Shared HMS1 crash-field & stage-2 rig vertex deformation WGSL (#584, #1141).
 * Included verbatim by both `HERO_SHADER` (`CRASH_POS_ONLY = false`) and `HERO_SHADOW_WGSL` (`CRASH_POS_ONLY = true`)
 * so beauty and dynamic shadow passes share one single owner for crumpled vertices, rigid kidneys/lamps, door seams,
 * bumper spring-back, and hood-hinge lift.
 */
