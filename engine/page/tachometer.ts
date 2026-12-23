// The desk's tachometer (#1332, hardware craft #1378): a machined round instrument, 0 to 9 ×1000 r/min, bottom right.
//
//   - A brushed bezel with a clean round foot (no tabs, no screws) over ~72% smoked glass and a dark matte plate. The
//     bezel is HTML (`.dh-bezel`), so it can wear the player's Finish & Fittings material, gradients and all; the dial's
//     markings, needle and read-outs stay the same in every finish.
//   - An N2O crown moulded round the top, from about half past eight over twelve to half past one: discrete Ice Cyan
//     LED segments in a milled groove, ending in an angled N2O tab. A spent segment is a dark groove, never blank.
//   - Vermilion hatching from 7.0 to 7.5, a solid Vermilion band from 7.5 to 9, figures 0 (at the foot) to 9.
//   - A tapered Vermilion pointer from under a matte pivot cap, with a short dark counterweight behind it, on a
//     spring (`needleStep`) that bounces off the rev limiter.
//   - A stepped recess in the lower right face: gear above (Vermilion), speed and its unit below (Warm Bone).
//
// This file is the numbers and the fixed drawing. living.ts `driveReadout` mounts it and moves it: each driving frame
// writes at most the needle's `transform`, the crown's `stroke-dashoffset`, two text nodes and a class on change.
// index.html styles it: bottom right on a desk, and by touch small and docked beside the minimap (#1333).
// Every element is closed by its own end tag: test/hud-mutations.mjs and test/driving-hud.mjs read this markup with a
// small parser of their own.

/** The figure at the end of the dial, in thousands of revs. */
export const TACH_MAX = 9
/** Where the hatched caution band begins, in thousands of revs. */
export const TACH_CAUTION = 7
/** Where the solid redline begins, in thousands of revs: the shift point. */
export const TACH_REDLINE = 7.5
/** The needle's angle at 0 and what each thousand adds, in degrees clockwise from twelve o'clock: 0 is at the foot. */
export const TACH_ZERO_DEG = 180
export const TACH_DEG_PER_K = 27
/** The N2O crown's ends, degrees clockwise from twelve o'clock: half past eight, over the top, to half past one. */
export const N2O_FROM_DEG = 255
export const N2O_TO_DEG = 405
/** The crown's LED segments. */
export const N2O_SEGMENTS = 20
/**
 * Radii on the dial's 200-unit square. The bezel's outer edge is the instrument's round foot; the crown sits on it
 * and nothing is drawn past `R_OUTER`, so the panel's square is the whole instrument (test/driving-hud.mjs).
 */
export const R_OUTER = 99
export const R_BEZEL = 88
export const R_FACE = 81
const R_CROWN = 93.5
/** Revs, as living.ts keeps them (0..1 of the dial), at and past which the engine is on its limiter. */
export const TACH_LIMITER = 0.96

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0)

/** The needle's angle for revs as living.ts keeps them (0..1 of the dial, a motor's too), unrounded. */
export function tachTarget(rpm: number): number {
  return TACH_ZERO_DEG + clamp01(rpm) * TACH_MAX * TACH_DEG_PER_K
}

/** The needle's angle for the revs, to the nearest half degree: a smaller change is not seen and is not written. */
export function tachAngle(rpm: number): number {
  return Math.round(tachTarget(rpm) * 2) / 2
}

/** True from the redline up: the band and the gear burn a little brighter, the moment to shift. */
export function atShiftPoint(rpm: number): boolean {
  return clamp01(rpm) * TACH_MAX >= TACH_REDLINE
}

/** The N2O crown's `stroke-dashoffset` (of a `pathLength` of 100) for the share of boost left, in half steps. */
export function n2oOffset(share: number): number {
  return Math.round((1 - clamp01(share)) * 200) / 2
}

/** The needle's state between frames: angle and angular speed, degrees and degrees a second. */
export interface Needle { deg: number; vel: number; t: number }
export const needleAt = (rpm: number): Needle => ({ deg: tachTarget(rpm), vel: 0, t: 0 })
/** Spring stiffness (rad/s) and damping ratio: a light overshoot that settles in about a fifth of a second. */
const NEEDLE_OMEGA = 30
const NEEDLE_ZETA = 0.62
/** The limiter's bounce: how far the needle drops back off the cut, degrees, and how often a second. */
export const LIMITER_DIP_DEG = 7
const LIMITER_HZ = 6

/**
 * One step of the needle toward the revs: a damped spring, so a blip overshoots a hair and a shift falls back with
 * weight. On the limiter the target itself dips and recovers ~12 times a second, as a fuel cut does. `dt` is clamped to
 * 0..0.1 s and stepped in pieces of at most 1/120 s, so a long frame neither explodes nor skips the spring; with
 * `still` (reduced motion) the needle is simply where the revs are. An electric motor has no fuel cut: `limiter` false
 * holds it steady at the top of the dial.
 */
export function needleStep(n: Needle, rpm: number, dt: number, still = false, limiter = true): Needle {
  let target = tachTarget(rpm)
  const step = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0
  if (still) return { deg: target, vel: 0, t: n.t + step }
  const t = n.t + step
  if (limiter && clamp01(rpm) >= TACH_LIMITER) target -= LIMITER_DIP_DEG * Math.abs(Math.sin(Math.PI * LIMITER_HZ * t))
  let { deg, vel } = n
  if (!Number.isFinite(deg) || !Number.isFinite(vel)) { deg = target; vel = 0 }
  const k = NEEDLE_OMEGA * NEEDLE_OMEGA, c = 2 * NEEDLE_ZETA * NEEDLE_OMEGA
  for (let left = step; left > 1e-6;) {
    const h = Math.min(1 / 120, left)
    vel += (k * (target - deg) - c * vel) * h
    deg += vel * h
    left -= h
  }
  // Never past the pins: the needle rests on the stop below 0 and above 9.
  const lo = TACH_ZERO_DEG, hi = TACH_ZERO_DEG + TACH_MAX * TACH_DEG_PER_K
  if (deg < lo) { deg = lo; vel = Math.max(0, vel) }
  if (deg > hi) { deg = hi; vel = Math.min(0, vel) }
  return { deg, vel, t }
}

const CENTRE = 100
const r1 = (v: number) => Math.round(v * 10) / 10
/** A point on the dial's 200-unit square, `deg` clockwise from twelve o'clock, to a tenth of a unit. */
export function at(deg: number, r: number): [number, number] {
  const a = (deg * Math.PI) / 180
  return [r1(CENTRE + r * Math.sin(a)), r1(CENTRE - r * Math.cos(a))]
}
function arc(from: number, to: number, r: number): string {
  const [x0, y0] = at(from, r), [x1, y1] = at(to, r)
  return `M${x0} ${y0}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x1} ${y1}`
}
/** A closed ring sector between two radii. */
function sector(from: number, to: number, rIn: number, rOut: number): string {
  const [ax, ay] = at(from, rOut), [bx, by] = at(to, rOut), [cx, cy] = at(to, rIn), [dx, dy] = at(from, rIn)
  const big = to - from > 180 ? 1 : 0
  return `M${ax} ${ay}A${rOut} ${rOut} 0 ${big} 1 ${bx} ${by}L${cx} ${cy}A${rIn} ${rIn} 0 ${big} 0 ${dx} ${dy}Z`
}
const degOf = (k: number) => TACH_ZERO_DEG + k * TACH_DEG_PER_K

const circle = (cls: string, r: number) => `<circle class="${cls}" cx="${CENTRE}" cy="${CENTRE}" r="${r}"></circle>`
const path = (cls: string, d: string, extra = '') => `<path class="${cls}" d="${d}"${extra}></path>`
const words = (cls: string, [x, y]: [number, number], say: string, extra = '') => `<text class="${cls}" x="${x}" y="${y}"${extra}>${say}</text>`

/**
 * The stepped recess for gear and speed, lower right (from 3 o'clock to about half past five): a gear slot above and a
 * wider speed slot stepped out to the left below it, its outer side on the face's curve. In dial units.
 */
export const BAY = { gearTop: 104, step: 131, left: 111, gearLeft: 131, r: 77, footDeg: 172 } as const
/** Its corners are turned at one radius, inside ones too: a milled pocket in the glass, not a black step (#2437). */
const BAY_CORNER = 7
export function bayPath(): string {
  const { gearTop, step, left, gearLeft, r, footDeg } = BAY, c = BAY_CORNER
  const right = r1(CENTRE + Math.sqrt(r * r - (gearTop - CENTRE) ** 2))
  const topDeg = 90 + (Math.asin((gearTop - CENTRE) / r) * 180) / Math.PI, turn = (c / r) * (180 / Math.PI)
  const [ax, ay] = at(topDeg + turn, r), [bx, by] = at(footDeg - 1.6 * turn, r), [, fy] = at(footDeg, r)
  return `M${gearLeft + c} ${gearTop}H${r1(right - c)}Q${right} ${gearTop} ${ax} ${ay}A${r} ${r} 0 0 1 ${bx} ${by}Q${left + 1} ${fy} ${left} ${r1(fy - 1.6 * c)}V${step + c}Q${left} ${step} ${left + c} ${step}H${gearLeft - c}Q${gearLeft} ${step} ${gearLeft} ${step - c}V${gearTop + c}Q${gearLeft} ${gearTop} ${gearLeft + c} ${gearTop}Z`
}

/** The fixed face: crown housing and its groove, plate and glass, scale, caution hatch, redline, figures, bay. */
export function tachFace(): string {
  let ticks = ''
  let figures = ''
  for (let half = 0; half <= TACH_MAX * 2; half++) {
    const k = half / 2, major = half % 2 === 0, deg = degOf(k)
    const [x0, y0] = at(deg, major ? 68 : 72.5), [x1, y1] = at(deg, 77)
    ticks += path(`tc-tick${major ? ' major' : ''}${k >= TACH_REDLINE ? ' red' : ''}`, `M${x0} ${y0}L${x1} ${y1}`)
    if (major) figures += words(`tc-num${k >= TACH_REDLINE ? ' red' : ''}`, at(deg, 57), String(k))
  }
  // The caution band: short Vermilion strokes leaning clockwise across the band, 7.0 to 7.5.
  let hatch = ''
  for (let k = TACH_CAUTION; k < TACH_REDLINE - 0.01; k += 0.1) {
    const [x0, y0] = at(degOf(k), 76.5), [x1, y1] = at(degOf(k) + 2.4, 81)
    hatch += `M${x0} ${y0}L${x1} ${y1}`
  }
  const red = sector(degOf(TACH_REDLINE), degOf(TACH_MAX), 76.5, 81)
  return '<svg class="dh-face" viewBox="0 0 200 200" aria-hidden="true">'
    + '<defs><linearGradient id="dh-spec" x1="0" y1="0" x2="1" y2="0">'
    + '<stop offset="0" stop-color="#fff" stop-opacity="0"></stop><stop offset="0.5" stop-color="#fff" stop-opacity="0.75"></stop><stop offset="1" stop-color="#fff" stop-opacity="0"></stop>'
    + '</linearGradient><radialGradient id="dh-plate" cx="0.39" cy="0.34" r="0.69">'
    + '<stop offset="0" stop-color="#414347"></stop><stop offset=".63" stop-color="#242629"></stop><stop offset="1" stop-color="#101113"></stop>'
    + '</radialGradient></defs>'
    // The crown's moulding: one piece from 8:30 over the top to the tab, sitting on the bezel's outer edge.
    + path('tc-crown', sector(N2O_FROM_DEG - 5, N2O_TO_DEG + 27, R_BEZEL - 1.5, R_OUTER))
    + path('tc-crown-lip', arc(N2O_FROM_DEG - 4, N2O_TO_DEG + 26, R_OUTER - 0.6))
    // The face, recessed inside the bezel: plate, its shadowed rim, and the glass's top sheen.
    + circle('tc-plate', R_FACE) + circle('tc-recess', R_FACE - 0.6)
    + path('tc-glass', arc(292, 428, R_FACE - 3.5))
    + path('tc-red-glow', red) + path('tc-red', red) + path('tc-hatch', hatch)
    + ticks + figures
    + words('tc-scale', [CENTRE, 76], '×1000 r/min')
    + path('tc-bay', bayPath())
    // The bezel's 1 px specular rim, catching light along its top.
    + path('tc-spec', arc(300, 420, R_BEZEL - 0.6), ' stroke="url(#dh-spec)"')
    + '</svg>'
}

/**
 * The N2O crown's LEDs, on a layer of their own so draining them repaints nothing else: the milled groove, the lit
 * Ice Cyan run (`.dh-n2o`, one `stroke-dashoffset`), the dark dividers that make it discrete segments, the angled tab.
 */
export function tachBoost(): string {
  const d = arc(N2O_FROM_DEG, N2O_TO_DEG, R_CROWN)
  // Dividers: one at every boundary between segments, centred on it, and the run's two ends.
  const seg = 100 / N2O_SEGMENTS, gap = 0.9
  const tab = N2O_TO_DEG + 13.5
  const [tx, ty] = at(tab, R_CROWN)
  // The tab: a plate leaning back along the rim, its leading edge cut at an angle.
  const tabShape = (() => {
    const a = at(N2O_TO_DEG + 2.5, R_OUTER - 1.5), b = at(N2O_TO_DEG + 25, R_OUTER - 1.5), c = at(N2O_TO_DEG + 20.5, R_BEZEL + 0.5), e = at(N2O_TO_DEG + 2.5, R_BEZEL + 0.5)
    return `M${a[0]} ${a[1]}A${R_OUTER - 1.5} ${R_OUTER - 1.5} 0 0 1 ${b[0]} ${b[1]}L${c[0]} ${c[1]}A${R_BEZEL + 0.5} ${R_BEZEL + 0.5} 0 0 0 ${e[0]} ${e[1]}Z`
  })()
  return '<svg class="dh-boost-arc" viewBox="0 0 200 200" aria-hidden="true">'
    + path('tc-n2o-track', d)
    + path('dh-n2o', d, ' pathLength="100" stroke-dasharray="100 100"')
    + path('tc-n2o-gaps', d, ` pathLength="100" stroke-dasharray="${gap} ${r1(seg - gap)}" stroke-dashoffset="${gap / 2}"`)
    + path('tc-n2o-tab', tabShape)
    + words('tc-n2o-label', [tx, ty], 'N<tspan class="tc-sub" dy="2">2</tspan><tspan dy="-2">O</tspan>', ` transform="rotate(${tab - 360} ${tx} ${ty})"`)
    + '</svg>'
}

/**
 * The needle, drawn pointing at twelve and turned whole by its `transform`: the tapered Vermilion blade with a warm
 * core, from under the pivot cap to the figures' inner edge, and the short dark counterweight behind the pivot.
 * The cap itself is `.dh-hub`, laid over it.
 */
export function tachNeedle(): string {
  return '<svg class="dh-needle" viewBox="0 0 200 200" aria-hidden="true">'
    + path('tc-weight', 'M96.4 100V118.5Q96.4 121.5 99 121.5H101Q103.6 121.5 103.6 118.5V100Z')
    + path('tc-blade', 'M96.6 100L99.3 31.5Q100 29.3 100.7 31.5L103.4 100Z')
    + path('tc-core', 'M100 96L100 36')
    + '</svg>'
}
