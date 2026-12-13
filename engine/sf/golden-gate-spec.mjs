// San Francisco Golden Gate Bridge reference alignment & deck profile (#1505).
// Extracted from `core.wasm` (`hero_gg`) so `engine/core` holds zero SF-specific
// geometry while `engine/test/golden-gate.mjs` keeps checking the built SF realm.

const GG_TOWER = 640.0
const GG_SOUTH = -1316.0
const GG_NORTH = 1413.0
const GG_PLANE = 13.7
const GG_SOUTH_LANDING_Y = 55.2
const GG_PLAZA_FALL = 0.03
const GG_PLAZA_FALL_RUN = 60.0
const GG_LANDING_Y = 73.35
const GG_EASE_S = -1082.0
const GG_EASE_N = 990.0
const GG_PLAZA_GRADE = 0.035
const GG_MARIN_GRADE = 0.04
const GG_ABUTMENT = 40.0
const GT_P0W = -72.0
const GT_DIR = [0.8, -0.6]
const GT_D = 60.0
const GT_RO = 28.0
const GT_RI = 9.0
const GT_BAR_TOP = 1.15
const GG_MOUTH_U = -1308.0
const GG_MOUTH_OUT = 44.0

const GG_101_SOUTH = [
  [-1330.0, 74.0], [-1310.0, 62.2], [-1300.0, 56.3], [-1280.0, 44.5], [-1260.0, 33.9],
  [-1240.0, 24.4], [-1220.0, 16.7], [-1200.0, 10.5], [-1180.0, 5.6], [-1160.0, 2.4], [-1140.0, 0.0],
]
const GG_101 = [
  [1220.0, 0.0], [1253.0, -3.5], [1282.0, -8.5], [1311.0, -16.5], [1325.0, -21.5],
  [1354.0, -34.5], [1380.0, -48.5], [1405.0, -66.0], [1425.0, -81.0],
]

const smooth01 = (t) => {
  const c = Math.max(0, Math.min(1, t))
  return c * c * (3 - 2 * c)
}

function ggBend(pts, u, before, after) {
  const n = pts.length
  const turn = (i) => (pts[i + 1][1] - pts[i][1]) / (pts[i + 1][0] - pts[i][0])
  const long = (i) => pts[i + 1][0] - pts[i][0]
  const first = before ?? turn(0)
  const last = after ?? turn(n - 2)
  let at = pts.findIndex((p) => p[0] > u)
  if (at < 0) at = n
  for (const corner of [Math.max(0, at - 1), Math.min(at, n - 1)]) {
    const [cu, cw] = pts[corner]
    const s0 = corner === 0 ? first : turn(corner - 1)
    const s1 = corner === n - 1 ? last : turn(corner)
    const reach = 0.35 * (corner === 0 ? long(0) : corner === n - 1 ? long(n - 2) : Math.min(long(corner - 1), long(corner)))
    const t = u - cu + reach
    if (t >= 0 && t < 2 * reach && s0 !== s1) {
      return [cw + s0 * (u - cu) + ((s1 - s0) * t * t) / (4 * reach), s0 + ((s1 - s0) * t) / (2 * reach)]
    }
  }
  const [i, s] = at === 0 ? [0, first] : at === n ? [n - 1, last] : [at - 1, turn(at - 1)]
  return [pts[i][1] + s * (u - pts[i][0]), s]
}

const ggLine = (u) => (u < 0 ? ggBend(GG_101_SOUTH, u, null, 0.0) : ggBend(GG_101, u, 0.0, null))
const ggOffset = (u, w) => {
  const [centre, slope] = ggLine(u)
  return (w - centre) / Math.hypot(1, slope)
}
const eased = (u, [u0, y0, m0], [u1, y1, m1]) => {
  const l = u1 - u0
  const t = Math.max(0, Math.min(1, (u - u0) / l))
  const t2 = t * t, t3 = t2 * t
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * l * m0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * l * m1
}
const ramp = (u, [u0, y0, m0], [u1, y1, m1]) => {
  const l = u1 - u0, rise = y1 - y0
  const c = 2 * rise * (m0 + m1) - l * (m0 * m0 + m1 * m1)
  const peak = (4 * rise + Math.sqrt(Math.max(0, 16 * rise * rise - 8 * l * c))) / (4 * l)
  const turn = (2 * peak - m0 - m1) / l
  const x = Math.max(0, Math.min(l, u - u0)), top = (peak - m0) / turn
  if (x <= top) return y0 + m0 * x + 0.5 * turn * x * x
  const t = x - top
  return y0 + m0 * top + 0.5 * turn * top * top + peak * t - 0.5 * turn * t * t
}
const ggRoad = (u) => {
  const a = Math.abs(u)
  const side = (v) => 75.0 - 0.012 * (v - GG_TOWER)
  if (a <= GG_TOWER) return 75.0 + 3.0 * (1.0 - (a / GG_TOWER) ** 2)
  if (u > GG_NORTH) return GG_LANDING_Y + GG_MARIN_GRADE * (u - GG_NORTH)
  if (u > GG_EASE_N) return eased(u, [GG_EASE_N, side(GG_EASE_N), -0.012], [GG_NORTH, GG_LANDING_Y, GG_MARIN_GRADE])
  if (u < GG_EASE_S) return ramp(u, [GG_SOUTH, GG_SOUTH_LANDING_Y, GG_PLAZA_GRADE], [GG_EASE_S, side(-GG_EASE_S), 0.012])
  return side(a)
}
const ggRoadAt = (u, off) => ggRoad(u) - GG_PLAZA_FALL * (1.0 - smooth01((u - GG_SOUTH) / GG_PLAZA_FALL_RUN)) * off
const gtFrame = (u, w) => {
  const du = u - GG_NORTH, dw = w - GT_P0W
  return [du * GT_DIR[0] + dw * GT_DIR[1], du * -GT_DIR[1] + dw * GT_DIR[0]]
}
const gtInside = (u, a, o) => {
  const conn = u >= GG_NORTH - 1.0 && a <= GT_D ? GG_PLANE - Math.abs(o) : -Infinity
  return Math.max(conn, GT_RO - Math.hypot(a - GT_D, o))
}
const ggMouthFrame = (u, w) => {
  const [w0, turn] = ggLine(GG_MOUTH_U)
  const long = Math.hypot(1, turn)
  const along = ((u - GG_MOUTH_U) + (w - w0) * turn) / long
  return [along, Math.abs(((w - w0) - (u - GG_MOUTH_U) * turn) / long) - GG_PLANE - 0.2]
}

/** Matches the legacy `gg_probe(which, u, w)` contract for `test/golden-gate.mjs`. */
export function ggProbe(which, u = 0, w = 0) {
  const [a, o] = gtFrame(u, w)
  switch (which) {
    case 0: return u < GG_NORTH - 1.0 ? ggRoadAt(u, ggOffset(u, w)) : ggRoad(u)
    case 1: return ggOffset(u, w)
    case 2: return ggLine(u)[0]
    case 3: return a
    case 4: return o
    case 5: return u < GG_NORTH - 1.0 ? -Infinity : gtInside(u, a, o)
    case 6: return ggMouthFrame(u, w)[0]
    case 7: return ggMouthFrame(u, w)[1]
    case 8: return GG_SOUTH
    case 9: return GG_NORTH
    case 10: return GG_PLANE
    case 11: return GT_D
    case 12: return GT_RO
    case 13: return GT_RI
    case 14: return GT_BAR_TOP
    case 15: return GG_MOUTH_OUT
    case 16: return GG_ABUTMENT
    case 17: return GG_MOUTH_U
    default: return Number.NaN
  }
}
