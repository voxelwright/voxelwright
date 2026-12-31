// Climbing over from the seat beside the driver's to the wheel, and back (#2447).
//
// No recording of it that we may ship was found, so it is made of what we have: the drawn body sits as it always does and
// is carried across, and its hands, hips and feet are led to places in this car. All of it is a function of how far
// across they are (`u`, 0 in the right-hand seat, 1 at the wheel), so getting out is the same climb run backwards, and
// somebody else's climb needs only that number told.
//
// The order is what makes it read as a climb: a hand goes to the wheel and the other presses on the seat, the near foot
// goes over the console, the hips follow it low under the roof, the far foot comes after, and the hands settle.

/** Seconds from one seat to the other. */
export const CLIMB_SECONDS = 1.05

type P = readonly [number, number, number]
const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/** How much of the way over the hips are. */
export const climbHips = (u: number): number => smooth(0.2, 0.84, u)
/** Off the seat: 0 sitting, 1 at the highest, half way over. */
export const climbRise = (u: number): number => smooth(0.06, 0.4, u) * (1 - smooth(0.62, 0.95, u))
/** How far each foot is over, and how high it is lifted (0..1). The one nearer the wheel goes first. */
export const climbFeet = (u: number): { readonly left: readonly [over: number, lift: number]; readonly right: readonly [over: number, lift: number] } => {
  const foot = (a: number, b: number): readonly [number, number] => {
    const over = smooth(a, b, u)
    return [over, Math.sin(Math.PI * over)]
  }
  return { left: foot(0.1, 0.5), right: foot(0.48, 0.92) }
}

export interface ClimbHands {
  readonly left?: { readonly at: P; readonly weight: number }
  readonly right?: { readonly at: P; readonly weight: number }
}

/** Where the hands are, in the world: `wheel` is its two grips, `seat` the edge of the right-hand seat, `up` the car's. */
export function climbHands(u: number, wheel: { readonly left: P; readonly right: P } | undefined, seat: P, up: P): ClimbHands {
  const press = smooth(0.02, 0.18, u)
  if (!wheel) return { right: { at: seat, weight: press * (1 - smooth(0.55, 0.85, u)) } }
  const { left: l, right: r } = wheel
  // Round the top of the rim from the grip on this side to the one on the far side.
  const turn = Math.PI * smooth(0.52, 0.9, u), c = Math.cos(turn), s = Math.sin(turn)
  const half = Math.hypot(r[0] - l[0], r[1] - l[1], r[2] - l[2]) / 2
  const rim = [0, 1, 2].map(k => (l[k] + r[k]) / 2 + (r[k] - l[k]) / 2 * c + up[k] * half * 0.6 * s) as [number, number, number]
  // The other lets go of the seat as the hips leave it behind, and comes up to the wheel.
  const goes = smooth(0.44, 0.94, u)
  return {
    left: { at: rim, weight: smooth(0.1, 0.5, u) },
    right: { at: [0, 1, 2].map(k => seat[k] + (r[k] - seat[k]) * goes + up[k] * 1.2 * Math.sin(Math.PI * goes)) as [number, number, number], weight: press },
  }
}
