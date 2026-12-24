// Rain on upright faces (#2648, Slice 9): what a wall is made of, how high over the ground it is, and the water that
// runs down it. The cover itself is `fn_wall_rain_cover` in wetness.ts. No texture, binding, ray or neighbour probe.
import { SURFACE_CLASSES } from './surface-class.ts'
import { WETNESS } from './wetness.ts'

/** Every length divides the 2048-cell wrap and every time divides 2048 s, so neither wrap leaves a seam. */
export const WALL_RAIN = {
  wrapCells: 2048,
  /** One column of water in every four cells... */
  pitchCells: 4,
  /** ...three cells wide at its foot, with soft edges. */
  coreHalf: 1.0,
  edgeHalf: 1.5,
  /** One front after another down a column, 6.4 m apart. */
  frontCells: 64,
  /** A front takes 16 or 32 s over that: 0.4 or 0.2 m/s. */
  fastSeconds: 16,
  slowSeconds: 32,
  /** What a column keeps between fronts. */
  rest: 0.35,
  /** The pattern's mean, for columns too thin to draw. */
  mean: 0.345,
  /** exp(-dampDecay * cells) is the base damp the brickmap bakes (brick-surface.ts, channel B). */
  dampDecay: 0.38,
  /** Rain fades out of the walls before the far model, which has none, takes over (cells). */
  fadeFrom: 2000,
  fadeTo: 3600,
} as const

const R = WALL_RAIN
const f = (x: number): string => (Number.isInteger(x) ? x.toFixed(1) : String(x))

/** Include after NOISE (`hash2i`) and SURFACE_CLASS_WGSL. Every helper has one exit. */
export const WALL_RAIN_WGSL = /* wgsl */ `
// 1 where rain reaches what is being shaded, 0 under a roof. The eye's own roof covers what it sees directly; a pane
// has the other side of the wall behind it.
var<private> rainReach: f32 = 1.0;

// Masonry, boards, plaster, metal and kerbs. Glass, water, leaves, earth and signs keep their own looks.
fn wallTakesRain(stuff: u32) -> bool {
  return stuff == 2u || stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u;
}
fn wallPorosity(kind: u32) -> f32 {
  let stuff = kind & 15u;
  let ci = (kind >> 8u) & 255u;
  var p = SURFACE_STUCCO.porosity;
  if (stuff == 9u && ci >= 16u && (ci - 16u) % 10u >= 2u) { p = SURFACE_PAINTED.porosity; }
  else if (stuff == 8u) { p = SURFACE_BRICK.porosity; }
  else if (stuff == 10u) { p = SURFACE_WOOD.porosity; }
  else if (stuff == 2u || stuff == 14u) { p = SURFACE_STONE.porosity; }
  else if (stuff == 7u) { p = SURFACE_CONCRETE.porosity; }
  else if (stuff == 12u) { p = SURFACE_METAL.porosity; }
  else if (stuff == 13u) { p = SURFACE_CANVAS.porosity; }
  return p;
}
// Cells over the ground, back out of the brickmap's base damp (0..1). inCell is how far up its own cell the point is.
fn wallHeightFromDamp(damp: f32, inCell: f32) -> f32 {
  return select(${f(WETNESS.wallHeightClamp)}, -log(clamp(damp, 1e-4, 1.0)) / ${f(R.dampDecay)} + inCell, damp > 0.0);
}
// Water running down in columns, its fronts sliding slowly to the ground. along and height are cells, time seconds.
// sharp is 1 where a column covers pixels enough to be drawn, 0 where only the mean is left.
fn wallRunoffColumn(along: f32, height: f32, time: f32, sharp: f32) -> f32 {
  let u = along / ${f(R.pitchCells)};
  let col = i32(floor(u)) & ${R.wrapCells / R.pitchCells - 1};
  let seed = hash2i(vec2i(col, 17));
  let pace = hash2i(vec2i(col, 53));
  let across = abs(fract(u) - 0.5) * ${f(R.pitchCells)};
  let body = 1.0 - smoothstep(${f(R.coreHalf)}, ${f(R.edgeHalf)}, across);
  let phase = fract(height / ${f(R.frontCells)} + time / select(${f(R.slowSeconds)}, ${f(R.fastSeconds)}, pace > 0.5) + seed);
  let trail = smoothstep(0.0, 0.04, phase) * (1.0 - smoothstep(0.1, 1.0, phase));
  return mix(${f(R.mean)}, body * mix(${f(R.rest)}, 1.0, trail) * (0.6 + 0.4 * seed), sharp);
}
`

const saturate = (x: number): number => Math.max(0, Math.min(1, x))
const fract = (x: number): number => x - Math.floor(x)
const smoothstep = (a: number, b: number, x: number): number => {
  const t = saturate((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

/** CPU mirror of WGSL `hash2i` (march/wgsl-lib.ts). */
function hash2i(x: number, y: number): number {
  let h = Math.imul(x, 73856093) ^ Math.imul(y, 83492791)
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995)
  return ((h ^ (h >>> 15)) >>> 8) / 16777216
}

/** CPU mirror of WGSL `wallPorosity`; `kind` packs the material in bits 0-3 and the colour index in bits 8-15. */
export function wallPorosity(kind: number): number {
  const stuff = kind & 15, ci = (kind >>> 8) & 255
  if (stuff === 9 && ci >= 16 && (ci - 16) % 10 >= 2) return SURFACE_CLASSES.painted.porosity
  if (stuff === 8) return SURFACE_CLASSES.brick.porosity
  if (stuff === 10) return SURFACE_CLASSES.wood.porosity
  if (stuff === 2 || stuff === 14) return SURFACE_CLASSES.stone.porosity
  if (stuff === 7) return SURFACE_CLASSES.concrete.porosity
  if (stuff === 12) return SURFACE_CLASSES.metal.porosity
  if (stuff === 13) return SURFACE_CLASSES.canvas.porosity
  return SURFACE_CLASSES.stucco.porosity
}

/** CPU mirror of WGSL `wallHeightFromDamp`. */
export function wallHeightFromDamp(damp: number, inCell: number): number {
  return damp > 0 ? -Math.log(Math.max(1e-4, Math.min(1, damp))) / R.dampDecay + inCell : WETNESS.wallHeightClamp
}

/** CPU mirror of WGSL `wallRunoffColumn`. */
export function wallRunoffColumn(along: number, height: number, time: number, sharp = 1): number {
  const u = along / R.pitchCells
  const col = Math.floor(u) & (R.wrapCells / R.pitchCells - 1)
  const seed = hash2i(col, 17), pace = hash2i(col, 53)
  const body = 1 - smoothstep(R.coreHalf, R.edgeHalf, Math.abs(fract(u) - 0.5) * R.pitchCells)
  const phase = fract(height / R.frontCells + time / (pace > 0.5 ? R.fastSeconds : R.slowSeconds) + seed)
  const trail = smoothstep(0, 0.04, phase) * (1 - smoothstep(0.1, 1, phase))
  const drawn = body * (R.rest + (1 - R.rest) * trail) * (0.6 + 0.4 * seed)
  return R.mean + (drawn - R.mean) * sharp
}
