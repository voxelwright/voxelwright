// The desk's tachometer (#1332): a round smoked-glass dial, 0 to 9 ×1000 r/min, with the Vermilion redline from 7.5,
// an ice-cyan N2O arc round its upper left rim, and the gear and speed recessed in its lower right face.
//
// This file is the dial's numbers and its fixed drawing. living.ts `driveReadout` mounts it and moves it: each driving
// frame it writes at most the needle's `transform`, the arc's `stroke-dashoffset` and two text nodes, and only when
// they change. index.html styles it (`pointer: fine` only; by touch the compact read-out stands in its place, #1333).

/** The figure at the end of the dial, in thousands of revs. */
export const TACH_MAX = 9
/** Where the redline begins, in thousands of revs. */
export const TACH_REDLINE = 7.5
/** The needle's angle at 0 and what each thousand adds, in degrees clockwise from twelve o'clock: 0 is at the foot. */
export const TACH_ZERO_DEG = 180
export const TACH_DEG_PER_K = 27
/** The N2O arc's ends, degrees clockwise from twelve o'clock: from nine round over the top. */
export const N2O_FROM_DEG = 266
export const N2O_TO_DEG = 396

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0)

/**
 * The needle's angle for the engine's revs as living.ts keeps them (0..1 of the dial, a motor's too, so an electric car
 * sweeps the same face), to the nearest half degree: a smaller change is not seen and is not written.
 */
export function tachAngle(rpm: number): number {
  return Math.round((TACH_ZERO_DEG + clamp01(rpm) * TACH_MAX * TACH_DEG_PER_K) * 2) / 2
}

/** The N2O arc's `stroke-dashoffset` (of a `pathLength` of 100) for the share of boost left, in half steps. */
export function n2oOffset(share: number): number {
  return Math.round((1 - clamp01(share)) * 200) / 2
}

const CENTRE = 100
/** A point on the dial's 200-unit square, `deg` clockwise from twelve o'clock. */
function at(deg: number, r: number): [number, number] {
  const a = (deg * Math.PI) / 180
  return [Math.round((CENTRE + Math.sin(a) * r) * 100) / 100, Math.round((CENTRE - Math.cos(a) * r) * 100) / 100]
}
function arc(from: number, to: number, r: number): string {
  const [x0, y0] = at(from, r), [x1, y1] = at(to, r)
  return `M${x0} ${y0}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x1} ${y1}`
}
const degOf = (k: number) => TACH_ZERO_DEG + k * TACH_DEG_PER_K

// (Every element is closed by its own end tag: test/hud-mutations.mjs reads this markup with a small parser of its own.)
const circle = (cls: string, r: number) => `<circle class="${cls}" cx="${CENTRE}" cy="${CENTRE}" r="${r}"></circle>`
const path = (cls: string, d: string, extra = '') => `<path class="${cls}" d="${d}"${extra}></path>`
const words = (cls: string, [x, y]: [number, number], say: string) => `<text class="${cls}" x="${x}" y="${y}">${say}</text>`

/** The fixed face: bezel, glass, redline, ticks and figures. Drawn once and never written to again. */
export function tachFace(): string {
  let ticks = ''
  let figures = ''
  for (let half = 0; half <= TACH_MAX * 2; half++) {
    const k = half / 2, major = half % 2 === 0, deg = degOf(k)
    const [x0, y0] = at(deg, major ? 66 : 70), [x1, y1] = at(deg, 75)
    ticks += path(`tc-tick${major ? ' major' : ''}${k >= TACH_REDLINE ? ' red' : ''}`, `M${x0} ${y0}L${x1} ${y1}`)
    if (major) figures += words(`tc-num${k >= TACH_REDLINE ? ' red' : ''}`, at(deg, 53), String(k))
  }
  const red = arc(degOf(TACH_REDLINE), degOf(TACH_MAX), 79)
  return '<svg class="dh-face" viewBox="0 0 200 200" aria-hidden="true">'
    + circle('tc-bezel', 86) + circle('tc-rim', 83) + circle('tc-glass', 82)
    + path('tc-red-glow', red) + path('tc-red', red)
    + ticks + figures
    + words('tc-scale', [CENTRE, 78], '×1000 r/min')
    + '</svg>'
}

/** The N2O arc, on a layer of its own so draining it repaints nothing else. Its fill is `.dh-n2o`. */
export function tachBoost(): string {
  const d = arc(N2O_FROM_DEG, N2O_TO_DEG, 93)
  return '<svg class="dh-boost-arc" viewBox="0 0 200 200" aria-hidden="true">'
    + path('tc-n2o-track', d)
    + path('dh-n2o', d, ' pathLength="100" stroke-dasharray="100 100"')
    + path('tc-n2o-gaps', d, ' pathLength="100"')
    + words('tc-n2o-label', at(N2O_TO_DEG + 15, 101), 'N2O')
    + '</svg>'
}
