// Where a street car is and which way it points, as a smooth function of where it is along its roads (#2323).
//
// A car rides arc length `s` along OSM polylines laid end to end (the roads behind, its own, the roads ahead). Read raw, that
// line has a corner at every OSM point and at every junction, and its lanes jump sideways at each corner (the lane's offset
// follows the segment it is on): a car that took its heading from the segment under it turned by tens of degrees in a frame.
//
// Here the lane's own line is made first: the polyline offset to the lane, its corners joined where the two sides meet (a
// mitre), also across junctions. It is then averaged over `±W` cells of arc length with a triangle weight. Each corner becomes
// a curve whose curvature rises and falls evenly, so neither the heading nor the rate it turns at ever jumps. The heading is
// the direction the car's own point moves in as `s` grows, so the car never crabs. Everything is a pure function of the roads,
// the lanes and `s`: the same numbers every frame, whatever `dt`, after a pose is restored, and on every page.
//
// With F and G the first and second integrals of the lane's line C, the triangle-weighted mean is
// `(G(s+W) − 2G(s) + G(s−W)) / W²`, exact for a polyline.

/** One road of a car's way: its centre polyline (x, z pairs), the arc length at each point, its length, and the
 * offset from the centre line of the lane the car keeps on it (cells, + to the side `lanePoint` offsets to). */
export interface PathPiece {
  readonly p: ArrayLike<number>
  readonly cum: ArrayLike<number>
  readonly len: number
  readonly off: number
}

export interface LanePose { x: number; z: number; heading: number; pace: number }

/** Half the window the lane is averaged over (cells of arc length): how far before a corner a car starts to turn. */
export const LANE_SMOOTH = 90
/** The furthest from a corner that its mitre moves the lane. */
const ZONE_MOST = 90
/** How far to either side a car's roads have to be known: past the window by a corner's zone, so that a road that comes into
 * reach moves nothing within the window. */
export const LANE_REACH = LANE_SMOOTH + ZONE_MOST
/** The fastest a street car turns (rad/s): full lock at a walking pace. A sharper bend is driven slower. */
export const YAW_RATE_MAX = 1.6
/** The step the heading is measured over (cells): small beside any curve the window leaves. */
const EPS = 0.5

const mp = { x: 0, z: 0 }
/**
 * Where the lane turns at a node, from it: between a segment running (ax, az) offset by `ao` and one running (bx, bz) offset
 * by `bo`. That is the meeting of the two offset lines (a mitre). Straight on with a change of lane they meet nowhere near:
 * the lane then runs across by way of the middle between the two. False for a way that doubles back: the lane steps there.
 */
function mitre(ax: number, az: number, ao: number, bx: number, bz: number, bo: number): boolean {
  const dot = ax * bx + az * bz
  if (dot < 0) {
    // Past a right angle the meeting point runs off along the street (on the inside the car would turn on nothing): it stays
    // as far from the node as at a right angle, so the car swings wide.
    const nx = -(az + bz), nz = ax + bx, l = Math.hypot(nx, nz)
    if (l < 0.2) return false
    const o = (ao + bo) * Math.SQRT1_2 / l
    mp.x = nx * o; mp.z = nz * o
    return true
  }
  const cr = bx * az - bz * ax
  if (Math.abs(cr) > 1e-3) {
    const dx = -bz * bo + az * ao, dz = bx * bo - ax * ao
    // How far along each line from its own offset point they meet.
    const lam = (bx * dz - bz * dx) / cr, mu = (ax * dz - az * dx) / cr
    if (Math.max(Math.abs(lam), Math.abs(mu)) < 1.5 * Math.max(Math.abs(ao), Math.abs(bo)) + 5) {
      mp.x = -az * ao + ax * lam; mp.z = ax * ao + az * lam
      return true
    }
  }
  mp.x = -(az * ao + bz * bo) / 2; mp.z = (ax * ao + bx * bo) / 2
  return true
}

// The lane's line within reach: segment `i` runs from arc length U[i] to U[i + 1], from its offset start (OX, OZ) along
// (TX, TZ). At the corner that starts segment `i` the mitre lies (AX, AZ) from the segment's own start and (BX, BZ) from the
// end of the one before; each fades out over its zone (ZA on, ZB back), across as many short segments as that takes.
const U: number[] = [], OX: number[] = [], OZ: number[] = [], TX: number[] = [], TZ: number[] = []
const AX: number[] = [], AZ: number[] = [], ZA: number[] = [], BX: number[] = [], BZ: number[] = [], ZB: number[] = []
const cuts: number[] = []
let count = 0
const zoneOf = (d: number) => Math.min(ZONE_MOST, 3 * d)

/** Lays out the lane over `[from, to]`, piece 0 starting at `start`; coordinates are taken from (x0, z0) to stay small. */
function layOut(pieces: readonly PathPiece[], start: number, from: number, to: number, x0: number, z0: number) {
  count = 0
  let base = start, wasOff = 0
  for (let k = 0; k < pieces.length; k++) {
    const { p, cum, len, off } = pieces[k], last = cum.length - 2
    for (let i = 0; i <= last; i++) {
      const u0 = base + cum[i], u1 = base + cum[i + 1]
      if (u1 < from && !(k === pieces.length - 1 && i === last)) continue
      if (u0 > to && count) return
      const dx = p[2 * i + 2] - p[2 * i], dz = p[2 * i + 3] - p[2 * i + 1], l = Math.hypot(dx, dz)
      if (!(l > 1e-6)) continue
      const n = count++, tx = dx / l, tz = dz / l
      U[n] = u0; TX[n] = tx; TZ[n] = tz
      OX[n] = p[2 * i] - x0 - tz * off; OZ[n] = p[2 * i + 1] - z0 + tx * off
      AX[n] = AZ[n] = ZA[n] = BX[n] = BZ[n] = ZB[n] = 0
      if (n && mitre(TX[n - 1], TZ[n - 1], wasOff, tx, tz, off)) {
        const mx = p[2 * i] - x0 + mp.x, mz = p[2 * i + 1] - z0 + mp.z, was = u0 - U[n - 1]
        AX[n] = mx - OX[n]; AZ[n] = mz - OZ[n]; ZA[n] = zoneOf(Math.hypot(AX[n], AZ[n]))
        BX[n] = mx - OX[n - 1] - TX[n - 1] * was; BZ[n] = mz - OZ[n - 1] - TZ[n - 1] * was; ZB[n] = zoneOf(Math.hypot(BX[n], BZ[n]))
      }
      wasOff = off
    }
    base += len
  }
}

const pt = { x: 0, z: 0 }
/** The lane's point at arc length `u`, on segment `i` (the first and last run straight on past their ends). */
function laneAt(i: number, u: number) {
  let x = OX[i] + TX[i] * (u - U[i]), z = OZ[i] + TZ[i] * (u - U[i])
  for (let j = 1; j <= i; j++) if (u < U[j] + ZA[j]) { const f = 1 - (u - U[j]) / ZA[j]; x += AX[j] * f; z += AZ[j] * f }
  for (let j = i + 1; j < count; j++) if (u > U[j] - ZB[j]) { const f = 1 - (U[j] - u) / ZB[j]; x += BX[j] * f; z += BZ[j] * f }
  pt.x = x; pt.z = z
}

/** The point of the smoothed lane at `s`. */
function lanePointAt(s: number, W: number, into: { x: number; z: number }) {
  const a = s - W, b = s + W
  // The line is straight between the corners and the ends of their zones.
  cuts.length = 0
  const cut = (u: number) => { if (u > a && u < b) cuts.push(u) }
  for (let j = 1; j < count; j++) { cut(U[j]); if (ZA[j]) cut(U[j] + ZA[j]); if (ZB[j]) cut(U[j] - ZB[j]) }
  cuts.push(s, b); cuts.sort((p, q) => p - q)
  let i = 0, t = a, fx = 0, fz = 0, gx = 0, gz = 0, mx = 0, mz = 0
  while (i + 1 < count && U[i + 1] <= a) i++
  for (const u of cuts) {
    const L = u - t
    if (L > 0) {
      laneAt(i, t); const ax = pt.x, az = pt.z
      laneAt(i, u)
      gx += fx * L + L * L * (2 * ax + pt.x) / 6; gz += fz * L + L * L * (2 * az + pt.z) / 6
      fx += L * (ax + pt.x) / 2; fz += L * (az + pt.z) / 2
      t = u
    }
    if (u === s) { mx = gx; mz = gz }
    while (i + 1 < count && U[i + 1] <= u) i++
  }
  into.x = (gx - 2 * mx) / (W * W); into.z = (gz - 2 * mz) / (W * W)
}

const p0 = { x: 0, z: 0 }, p1 = { x: 0, z: 0 }

/**
 * The pose of a car a part `f` (0 to 1) of the way through a turn about: it drives an arc from where it stood to where it
 * joins the other side, pointing along the arc, and what the arc leaves over (the two sides are rarely one arc apart) is
 * spread over the turn. It turns towards the side it is going to.
 */
export function turnAboutPose(u: { fromX: number; fromZ: number; fromHeading: number; toX: number; toZ: number; toHeading: number }, f: number, out: { x: number; z: number; heading: number }) {
  const turn = turnAboutAngle(u), e = f * f * (3 - 2 * f)
  const dx = u.toX - u.fromX, dz = u.toZ - u.fromZ
  // The arc of radius 1 from the start, whole and as far as it has come.
  const h0 = u.fromHeading, way = turn < 0 ? -1 : 1
  const arcX = (a: number) => way * (Math.sin(h0 + a) - Math.sin(h0)), arcZ = (a: number) => way * (Math.cos(h0) - Math.cos(h0 + a))
  const wx = arcX(turn), wz = arcZ(turn), w2 = wx * wx + wz * wz
  const r = w2 > 1e-6 ? Math.max(0, (dx * wx + dz * wz) / w2) : 0
  out.x = u.fromX + r * arcX(turn * e) + (dx - r * wx) * e
  out.z = u.fromZ + r * arcZ(turn * e) + (dz - r * wz) * e
  out.heading = h0 + turn * e
}
/** How far a turn about turns (radians, signed): the short way round, or about a half turn the way its other side lies. */
export function turnAboutAngle(u: { fromX: number; fromZ: number; fromHeading: number; toX: number; toZ: number; toHeading: number }): number {
  const d = Math.atan2(Math.sin(u.toHeading - u.fromHeading), Math.cos(u.toHeading - u.fromHeading))
  if (Math.abs(d) < 2.4) return d
  const side = (u.toZ - u.fromZ) * Math.cos(u.fromHeading) - (u.toX - u.fromX) * Math.sin(u.fromHeading)
  return Math.abs(side) > 1 && side * d < 0 ? d - Math.sign(d) * 2 * Math.PI : d
}

/**
 * The pose of a car at `s` (cells along `pieces`, piece 0 starting at `start`, usually minus the length of the roads
 * before). `pace` is how far the car's point moves per cell of `s`: under 1 on the inside of a curve.
 */
export function smoothLanePose(pieces: readonly PathPiece[], start: number, s: number, w: number, out: LanePose): LanePose {
  const x0 = pieces[0].p[0], z0 = pieces[0].p[1]
  layOut(pieces, start, s - EPS - w - ZONE_MOST, s + EPS + w + ZONE_MOST, x0, z0)
  if (!count) return out
  lanePointAt(s - EPS, w, p0)
  lanePointAt(s + EPS, w, p1)
  const dx = p1.x - p0.x, dz = p1.z - p0.z, d = Math.hypot(dx, dz)
  out.x = x0 + (p0.x + p1.x) / 2
  out.z = z0 + (p0.z + p1.z) / 2
  if (d > 1e-6) out.heading = Math.atan2(dz, dx)
  out.pace = d / (2 * EPS)
  return out
}
