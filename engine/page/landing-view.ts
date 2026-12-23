// How the landing's still view is framed, and what of the city it can see (#708, landing/view.ts): the one rule for which of the city's cells it makes (the
// view gives it to the world as `unseen`) and which tiles its folder holds (sf/landing.mjs). The first view looks down the
// far model's wedge (far.ts `wedge`: its apex at the arrival, the compass bearings it lies between); the landing's eye
// never turns, so a column wholly outside that wedge, and not near the eye, is never in its picture; nor one past the
// wedge's reach (its `far`), where the realm's first view had made no cells either when its picture settled. The wedge
// is widened (a wider window than the photograph's, the phone's upright lens), a column is padded by a tall building's
// shadow at the first view's sun, and everything near the eye is kept whatever its bearing (what lights and shades it).
// Pure, with no imports: Node reads it as it is.

/** The far model's wedge as the release lists it: its apex (cells, x and z), the compass bearings (degrees) it spans and its reach (metres). */
export interface Wedge { at: readonly [number, number]; from: number; to: number; far: number }

/** Cells (10 cm) round the eye kept whatever their bearing. */
export const NEAR = 1500
/** Degrees the wedge is widened by on each side. */
export const WIDEN = 12
/** Cells a column is padded by: the shadow of an 85 m building with the first view's sun 55 degrees up. */
export const PAD = 600

/**
 * The widest window the city fills, width over height: the release's far model is cut for one 2019 by 865
 * (sf/far/landing.mjs), and past its sides there is water. The page's wide still has this shape
 * (services/site/scripts/stills.mjs).
 */
export const WIDEST = 2500 / 1080

/**
 * The lens for a window `aspect` wide, from the tangent of half the angle the picture has up and down. A window wider
 * than `WIDEST` keeps that one's sides and its top, where PLAY and the pyramid's point are, and gives up the roofs at its
 * foot, as the still laid over its box from the top does (static/home/home.css `.frame`): `up` is how far the eye is
 * raised for it (radians).
 */
export function lensFor(whole: number, aspect: number): { tanHalf: number; up: number } {
  const tanHalf = whole * Math.min(1, WIDEST / aspect)
  return { tanHalf, up: Math.atan(whole) - Math.atan(tanHalf) }
}

/** The smallest face of the skyline that is drawn: the angle it takes (degrees), and the pixels it need not pass. */
const FACE = { degrees: 0.06, most: 1.5 }

/**
 * That face in pixels (far.ts `detail`), of a picture drawn `high` pixels high. By its angle and not by the pixels alone:
 * at a phone's few, or at a slow machine's, thin walls fell under the limit a tier has for driving and the towers stood
 * torn, the sky through them.
 */
export function faceDetail(high: number, tanHalf: number): number {
  return Math.min(FACE.most, (FACE.degrees * high * Math.PI) / 360 / tanHalf)
}

const TAU = Math.PI * 2
/** The compass bearing (radians, 0 north, -z; a quarter east, +x) from the apex to (x, z), as far.ts `handover`. */
const bearingOf = (dx: number, dz: number): number => { const b = Math.atan2(dx, -dz); return b < 0 ? b + TAU : b }

/** Whether the box of cells `[x0, x1] x [z0, z1]` lies wholly where the landing's still view does not see. */
export function unseen(wedge: Wedge, x0: number, z0: number, x1: number, z1: number): boolean {
  const [ax, az] = wedge.at
  x0 -= PAD; z0 -= PAD; x1 += PAD; z1 += PAD
  const nx = Math.max(x0 - ax, 0, ax - x1), nz = Math.max(z0 - az, 0, az - z1)
  const d2 = nx * nx + nz * nz
  if (d2 <= NEAR * NEAR) return false
  if (d2 > wedge.far * wedge.far * 100) return true
  const lo = ((wedge.from - WIDEN) / 360) * TAU, hi = ((wedge.to + WIDEN) / 360) * TAU
  const within = (b: number) => (lo <= hi ? b >= lo && b <= hi : b >= lo || b <= hi)
  for (const [x, z] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]]) if (within(bearingOf(x - ax, z - az))) return false
  // Neither edge of the wedge crosses the box (a box between the edges has a corner within them, above).
  for (const b of [lo, hi]) {
    const dx = Math.sin(b), dz = -Math.cos(b)
    let t0 = 0, t1 = Infinity
    for (const [d, o, a, c] of [[dx, ax, x0, x1], [dz, az, z0, z1]]) {
      if (Math.abs(d) < 1e-12) { if (o < a || o > c) { t1 = -1; break } continue }
      const ta = (a - o) / d, tc = (c - o) / d
      t0 = Math.max(t0, Math.min(ta, tc)); t1 = Math.min(t1, Math.max(ta, tc))
    }
    if (t0 <= t1) return false
  }
  return true
}
