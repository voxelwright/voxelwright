// Whether rain reaches the player's own body (#1666). Pedestrians carry `sheltered` from their awning probe
// (`ped-system.ts`); the player had only the GI probe's sky estimate, which is gone when character GI is off
// (`?charGi=0`, lower tiers). This is the same column rule SF's screen rain uses (`local-lights.ts` `covered`, so
// clothes and streaks flip together): something stands within 8 m over the head. Leaves and water are not counted.
// Bounded: at most `COVER_REACH` kind lookups, asked again only when the head moves to another cell, or after
// `COVER_STALE_MS` in the same one (a roof built or broken over a player standing still).

/** Cells above the head the column is asked about (8 m). */
export const COVER_REACH = 80
/** How high above the feet the column starts (cells): a 17.6-cell body's head, as `local-lights.ts` asks it. */
export const COVER_HEAD = 16.5
/** Re-ask the same head cell after this long (ms). */
export const COVER_STALE_MS = 500
/** Re-ask a head that moved at most 2 cells no sooner than this (ms): ~12 Hz at a walk. */
export const COVER_NEAR_MS = 80

const WATER = 5, LEAVES = 13

/** Whether anything that keeps rain off stands within `COVER_REACH` cells above `(x, y, z)` (head cell). */
export function coveredOverhead(kind: (x: number, y: number, z: number) => number, x: number, y: number, z: number): boolean {
  for (let k = 1; k <= COVER_REACH; k++) {
    const m = kind(x, y + k, z) & 15
    if (m !== 0 && m !== WATER && m !== LEAVES) return true
  }
  return false
}

/** A throttled cover probe over a world's `kind`: `(feet, nowMs) => covered`. Counts its lookups for checks. */
export function rainCover(kind: (x: number, y: number, z: number) => number): {
  at(feet: readonly [number, number, number], now: number): boolean
  readonly lookups: number
} {
  let hx = NaN, hy = NaN, hz = NaN, askedAt = -1e9, covered = false, lookups = 0
  const counted = (x: number, y: number, z: number): number => { lookups++; return kind(x, y, z) }
  return {
    at(feet, now) {
      const x = Math.floor(feet[0]), y = Math.floor(feet[1] + COVER_HEAD), z = Math.floor(feet[2])
      if (x === hx && y === hy && z === hz && now - askedAt < COVER_STALE_MS) return covered
      if (Math.abs(x - hx) <= 2 && Math.abs(y - hy) <= 2 && Math.abs(z - hz) <= 2 && now - askedAt < COVER_NEAR_MS) return covered
      hx = x; hy = y; hz = z; askedAt = now
      return (covered = coveredOverhead(counted, x, y, z))
    },
    get lookups() { return lookups },
  }
}
