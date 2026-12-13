// Knobs and small WGSL pieces every part of the shade pass shares (#1603: split from march-shade.ts).
/**
 * Style C distant hillsides (#1288), in 10 cm cells: from `midFrom` (1.2 km) to `midTo` (2.2 km) hillside terrain
 * (earth, rock, grass, sand, leaves) blends into the macro folds at every hour, as it already did by day from 3.2 km.
 * Within the band the folds also lift the sun map's coarse self-shadow and the screen-space AO.
 */
export const STYLE_C_HILL = { midFrom: 12000, midTo: 22000 } as const
/** `?stepwalls=0` (#255): a far wall's steps lit a face at a time, as they were (for A/B at one camera). */
export const STEP_WALLS = new URLSearchParams(globalThis.location?.search ?? '').get('stepwalls') !== '0'
/**
 * Whether the normals fitted from a cell's neighbours (a slope's steps, a wall off the grid) ask for those cells
 * through `solidNear`, which keeps the walk down the tree to the last block of sixteen asked (#704): the same answers
 * with about a third of the reads. `?nearprobes=0` asks each cell from the top, as before.
 */
export const NEAR_PROBES = new URLSearchParams(globalThis.location?.search ?? '').get('nearprobes') !== '0'
/**
 * Whether the sky a mirror shows is worked out only where no traced reflection takes its place (#704): the same
 * picture. `?lazysky=0` works it out for every mirror, as before.
 */
export const LAZY_MIRROR_SKY = new URLSearchParams(globalThis.location?.search ?? '').get('lazysky') !== '0'
// Precomputed WGSL constant tables (eliminates per-pixel transcendental/normalize ops & local var arrays on Metal, #1597).
export const SUN_VOGEL_8_WGSL = `const SUN_VOGEL_8 = array<vec2f, 8>(${Array.from({ length: 8 }, (_, k) => {
  const rad = Math.sqrt((k + 0.5) * 0.125)
  const ang = k * 2.3999632 + 0.35
  return `vec2f(${(Math.cos(ang) * rad).toFixed(7)}, ${(Math.sin(ang) * rad).toFixed(7)})`
}).join(', ')});`
export const KRING_OFF_LIST = [[2, 0], [2, 2], [0, 2], [-2, 2], [-2, 0], [-2, -2], [0, -2], [2, -2]] as const
export const KRING_WGSL = `const KRING_OFF = array<vec2i, 8>(${KRING_OFF_LIST.map(([x, z]) => `vec2i(${x}, ${z})`).join(', ')});
const KRING_DIR = array<vec2f, 8>(${KRING_OFF_LIST.map(([x, z]) => {
  const inv = 1 / Math.hypot(x, z)
  return `vec2f(${(x * inv).toFixed(7)}, ${(z * inv).toFixed(7)})`
}).join(', ')});`
export const RING_OFF_LIST = [[5, 0], [4, 2], [3, 3], [2, 4], [0, 5], [-2, 4], [-3, 3], [-4, 2]] as const
export const RING_WGSL = `const RING_OFF = array<vec2i, 8>(${RING_OFF_LIST.map(([x, z]) => `vec2i(${x}, ${z})`).join(', ')});
const RING_DIR = array<vec2f, 8>(${RING_OFF_LIST.map(([x, z]) => {
  const inv = 1 / Math.hypot(x, z)
  return `vec2f(${(x * inv).toFixed(7)}, ${(z * inv).toFixed(7)})`
}).join(', ')});`
export const BESIDE4_WGSL = `const BESIDE4 = array<vec3i, 4>(vec3i(1, 0, 0), vec3i(-1, 0, 0), vec3i(0, 0, 1), vec3i(0, 0, -1));`
export const AROUND13_WGSL = `const AROUND13 = array<vec3i, 13>(vec3i(3,0,0), vec3i(0,3,0), vec3i(0,0,3), vec3i(2,2,0), vec3i(2,-2,0), vec3i(2,0,2), vec3i(2,0,-2), vec3i(0,2,2), vec3i(0,2,-2), vec3i(2,2,2), vec3i(2,2,-2), vec3i(2,-2,2), vec3i(2,-2,-2));`
// A stepped sash can cross the active image edge inside a larger allocation.
export const DISPLAY_CUT_WGSL = /* wgsl */ `
fn onScreenPane(p: vec2i, res: vec2i) -> bool {
  return all(p >= vec2i(0)) && all(p < res);
}
fn cutGlint(light: vec3f, facet: f32) -> vec3f {
  // Fresh facets reflect the pane's sun, sky and local light before tinting.
  return vec3f(1.3, 1.7, 2.1) * light * smoothstep(0.34, 0.76, facet);
}
`
