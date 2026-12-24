// Dry, linear-space finishes (#2648). Asphalt's base matches slot 6 in materials(). Its existing
// road layer still owns wear, aggregate and crack tilt, so add no unit variation there.
export const SURFACE_CLASSES = {
  brick:    { baseRough: 0.82, roughVar: 0.10, porosity: 0.85, tiltStrength: 0.10 },
  stucco:   { baseRough: 0.74, roughVar: 0.06, porosity: 0.45, tiltStrength: 0.05 },
  painted:  { baseRough: 0.46, roughVar: 0.08, porosity: 0.20, tiltStrength: 0.12 },
  wood:     { baseRough: 0.62, roughVar: 0.12, porosity: 0.55, tiltStrength: 0.08 },
  stone:    { baseRough: 0.68, roughVar: 0.10, porosity: 0.40, tiltStrength: 0.06 },
  concrete: { baseRough: 0.80, roughVar: 0.07, porosity: 0.65, tiltStrength: 0.04 },
  asphalt:  { baseRough: 0.92, roughVar: 0.00, porosity: 0.70, tiltStrength: 0.00 },
  canvas:   { baseRough: 0.88, roughVar: 0.04, porosity: 0.75, tiltStrength: 0.00 },
  metal:    { baseRough: 0.34, roughVar: 0.10, porosity: 0.00, tiltStrength: 0.00 },
} as const
export type SurfaceClass = typeof SURFACE_CLASSES[keyof typeof SURFACE_CLASSES]
export const MORTAR_ROUGH = 0.95

/** Exact 24-bit hash3i(i, j, 7) from march/materials.ts, centred like wallGrain.
 * Pass whole brick, board or slab indices. The same value drives albedo and roughness. */
export function surfaceUnitHash(i: number, j: number, seed: number): number {
  let h = Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(7, 83492791) ^ Math.imul(seed, 2654435761)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  return ((h ^ (h >>> 15)) >>> 8) / 16777216 - 0.5
}

export function surfaceTilt(strength: number, plus: number, minus: number, seen: number): number {
  return strength * (plus - minus) * seen
}

/** Lost slope variance widens the GGX lobe in alpha² space. Guard against pow rounding down. */
export function surfaceSpecularAA(r: number, strength: number, seen: number): number {
  const v = strength * strength * (1 - seen)
  const a2 = r * r * r * r
  return Math.max(r, Math.pow(Math.min(a2 + Math.min(2 * v, 0.18), 1), 0.25))
}

export function surfaceRoughness(mat: SurfaceClass, unitHash: number, seen: number, mortar: number): number {
  const r = mat.baseRough + 2 * unitHash * mat.roughVar * seen
  return surfaceSpecularAA(r * (1 - mortar) + MORTAR_ROUGH * mortar, mat.tiltStrength, seen)
}

/** Pass filtered joint coverage times visibility. Lamps receive 60% of the ambient loss. */
export function surfaceCavity(joint: number): number {
  return 1 - joint * 0.6
}

export function surfaceLampCavity(cavity: number): number {
  return 1 - (1 - cavity) * 0.6
}

const classes = Object.entries(SURFACE_CLASSES).map(([name, mat]) => {
  const values = [mat.baseRough, mat.roughVar, mat.porosity, mat.tiltStrength].map(x => x.toFixed(2))
  return `const SURFACE_${name.toUpperCase()} = SurfaceClass(${values.join(', ')});`
}).join('\n')

/** Include after PAINT for hash3i. No texture, binding, ray or screen-space derivative. */
export const SURFACE_CLASS_WGSL = /* wgsl */ `
struct SurfaceClass { baseRough: f32, roughVar: f32, porosity: f32, tiltStrength: f32 }
${classes}
fn surfaceUnitHash(i: f32, j: f32, seed: u32) -> f32 {
  return hash3i(vec3i(i32(i), i32(j), 7), seed) - 0.5;
}
fn surfaceTilt(strength: f32, plus: f32, minus: f32, seen: f32) -> f32 {
  return strength * (plus - minus) * seen;
}
fn surfaceSpecularAA(r: f32, strength: f32, seen: f32) -> f32 {
  let v = strength * strength * (1.0 - seen);
  let a2 = r * r * r * r;
  return max(r, pow(min(a2 + min(2.0 * v, 0.18), 1.0), 0.25));
}
fn surfaceRoughness(mat: SurfaceClass, unitHash: f32, seen: f32, mortar: f32) -> f32 {
  let r = mat.baseRough + 2.0 * unitHash * mat.roughVar * seen;
  return surfaceSpecularAA(mix(r, ${MORTAR_ROUGH}, mortar), mat.tiltStrength, seen);
}
fn surfaceCavity(joint: f32) -> f32 {
  return 1.0 - joint * 0.6;
}
fn surfaceLampCavity(cavity: f32) -> f32 {
  return 1.0 - (1.0 - cavity) * 0.6;
}
`
