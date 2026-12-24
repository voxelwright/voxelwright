// Where cars park at a kerb that the lanes beside it leave too little room for.
//
// Clay's block down to Grant is 8.5 to 8.9 m from kerb to kerb and has two lanes. Every place at its kerbs reaches into one of
// them, so the block stood empty (#2504). At the right-hand kerb the cars reach in by little, and moving cars get by them.

/** How far into a lane a car may be parked there (cells), over what is let through at every kerb. */
export const KERB_LEAN = 3

/** The first and the last place at those kerbs (cells: x, z, x, z). */
const KERBS: readonly (readonly [number, number, number, number])[] = [
  [521938, 668617, 522528, 668519],
]
/** How far off the line between the two a place still is one of them, and how far past its ends (cells). */
const BESIDE = 12, PAST = 20

export function kerbLean(x: number, z: number): number {
  for (const [ax, az, bx, bz] of KERBS) {
    const len = Math.hypot(bx - ax, bz - az), ux = (bx - ax) / len, uz = (bz - az) / len
    const on = (x - ax) * ux + (z - az) * uz
    if (on > -PAST && on < len + PAST && Math.abs((z - az) * ux - (x - ax) * uz) < BESIDE) return KERB_LEAN
  }
  return 0
}
