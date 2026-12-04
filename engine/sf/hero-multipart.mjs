// Class-A multi-part hero skins (#584).
//
// A car is authored as panels. Each panel is a trimmed region of a smooth
// surface: a cubic B-spline height field over a 2D frame (side, top, front,
// rear or a stadium wrapped around the plan view), fitted by regularized
// least squares to the outer envelope of a posed source. Panels are
// triangulated from their outlines (constrained Delaunay with interior
// lattice points), take analytic normals from the fitted surface, and roll
// into recessed shut-line flanges. All positions are primary fine cells of
// the posed car: x long (front at +x), y up, z across with the mirror plane
// at z = mid.
import { HERO_PART_ID, MAX_HERO_PART_ID } from '../page/hero-limits.mjs'

export { HERO_PART_ID, MAX_HERO_PART_ID }
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s]
export const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s]
export const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2])
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]
}
export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
export const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

// ---------------------------------------------------------------------------
// Frames. point(u, v, h) -> xyz; inverse(xyz) -> [u, v, h]. +h points outward.

export function axisFrame(uAxis, vAxis, hAxis, sign = 1, origin = 0) {
  return {
    kind: 'axis',
    point: (u, v, h) => {
      const p = [0, 0, 0]
      p[uAxis] = u; p[vAxis] = v; p[hAxis] = origin + sign * h
      return p
    },
    inverse: (p) => [p[uAxis], p[vAxis], (p[hAxis] - origin) * sign],
  }
}

/**
 * Right half of a rounded rectangle in plan (x, z): s runs from the front
 * centre (s = 0) round the front corner, along the side and round the rear
 * corner to the rear centre. h is the distance outward from the guide.
 */
export function stadiumFrame({ front, rear, half, radius, mid }) {
  const L1 = half - radius, arc = Math.PI * radius / 2, L2 = front - rear - 2 * radius
  const fc = [front - radius, mid + half - radius], rc = [rear + radius, mid + half - radius]
  const total = 2 * L1 + 2 * arc + L2
  const guide = (s) => {
    if (s <= L1) return { at: [front, mid + s], n: [1, 0] }
    if (s <= L1 + arc) {
      const a = (s - L1) / radius
      return { at: [fc[0] + Math.cos(a) * radius, fc[1] + Math.sin(a) * radius], n: [Math.cos(a), Math.sin(a)] }
    }
    if (s <= L1 + arc + L2) return { at: [fc[0] - (s - L1 - arc), mid + half], n: [0, 1] }
    if (s <= L1 + 2 * arc + L2) {
      const a = Math.PI / 2 + (s - L1 - arc - L2) / radius
      return { at: [rc[0] + Math.cos(a) * radius, rc[1] + Math.sin(a) * radius], n: [Math.cos(a), Math.sin(a)] }
    }
    return { at: [rear, mid + half - radius - (s - L1 - 2 * arc - L2)], n: [-1, 0] }
  }
  const frame = {
    kind: 'stadium', total, L1, arc, L2, front, rear, half, radius, mid,
    point: (s, y, h) => {
      const { at, n } = guide(s)
      return [at[0] + n[0] * h, y, at[1] + n[1] * h]
    },
    inverse: ([x, y, z]) => {
      if (z < mid) {
        // The left half continues past either mirror end of the parameter.
        const [s, yy, h] = frame.inverse([x, y, 2 * mid - z])
        return [s < total / 2 ? -s : 2 * total - s, yy, h]
      }
      const zz = z
      if (zz <= fc[1] && x >= fc[0]) return [zz - mid, y, x - front]
      if (zz <= rc[1] && x <= rc[0]) return [L1 + 2 * arc + L2 + (rc[1] - zz), y, rear - x]
      if (x <= fc[0] && x >= rc[0]) return [L1 + arc + (fc[0] - x), y, zz - (mid + half)]
      const c = x > fc[0] ? fc : rc
      const a = Math.atan2(zz - c[1], x - c[0])
      const s = x > fc[0] ? L1 + a * radius : L1 + arc + L2 + (a - Math.PI / 2) * radius
      return [s, y, Math.hypot(x - c[0], zz - c[1]) - radius]
    },
  }
  return frame
}

// ---------------------------------------------------------------------------
// Source sampling: the outermost source height per texel of a frame domain.

export function sampleSource(src, frame, [u0, u1, v0, v1], res, keep = null) {
  const W = Math.ceil((u1 - u0) * res), H = Math.ceil((v1 - v0) * res)
  const h = new Float32Array(W * H).fill(NaN)
  const P = src.positions, I = src.indices
  const map = new Float32Array(P.length)
  for (let i = 0; i < P.length; i += 3) map.set(frame.inverse([P[i], P[i + 1], P[i + 2]]), i)
  const triangles = I.length / 3
  for (let f = 0; f < triangles; f++) {
    if (keep && !keep(f)) continue
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3
    const x0 = (map[a] - u0) * res, y0 = (map[a + 1] - v0) * res, z0 = map[a + 2]
    const x1 = (map[b] - u0) * res, y1 = (map[b + 1] - v0) * res, z1 = map[b + 2]
    const x2 = (map[c] - u0) * res, y2 = (map[c + 1] - v0) * res, z2 = map[c + 2]
    // Frames may wrap; skip triangles that straddle a discontinuity.
    if (Math.max(Math.abs(x0 - x1), Math.abs(x1 - x2), Math.abs(x0 - x2)) > 8 * res) continue
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
    if (Math.abs(area) < 1e-12) continue
    const minX = Math.max(0, Math.ceil(Math.min(x0, x1, x2) - 0.5)), maxX = Math.min(W - 1, Math.floor(Math.max(x0, x1, x2) - 0.5))
    const minY = Math.max(0, Math.ceil(Math.min(y0, y1, y2) - 0.5)), maxY = Math.min(H - 1, Math.floor(Math.max(y0, y1, y2) - 0.5))
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5, py = y + 0.5
      const w0 = ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py)) / area
      const w1 = ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py)) / area
      const w2 = 1 - w0 - w1
      if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue
      const z = w0 * z0 + w1 * z1 + w2 * z2
      const i = y * W + x
      if (!(z <= h[i])) h[i] = z
    }
  }
  return { W, H, res, u0, v0, h }
}

/** Bilinear lookup in a sampled frame that ignores empty texels; NaN when nothing is near. */
export function sampledAt(map, u, v) {
  const fx = (u - map.u0) * map.res - 0.5, fy = (v - map.v0) * map.res - 0.5
  const x0 = Math.floor(fx), y0 = Math.floor(fy)
  let sum = 0, weight = 0
  for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
    const x = x0 + i, y = y0 + j
    if (x < 0 || y < 0 || x >= map.W || y >= map.H) continue
    const d = map.h[y * map.W + x]
    if (!Number.isFinite(d)) continue
    const w = (i ? fx - x0 : 1 - fx + x0) * (j ? fy - y0 : 1 - fy + y0) + 1e-6
    sum += d * w; weight += w
  }
  return weight > 1e-5 ? sum / weight : NaN
}

// ---------------------------------------------------------------------------
// Regularized least-squares fit of a uniform cubic B-spline height field.

function basis(t) {
  const s = 1 - t
  return [s * s * s / 6, (3 * t * t * t - 6 * t * t + 4) / 6, (-3 * t * t * t + 3 * t * t + 3 * t + 1) / 6, t * t * t / 6]
}
function basisD(t) {
  const s = 1 - t
  return [-s * s / 2, (3 * t * t - 4 * t) / 2, (-3 * t * t + 2 * t + 1) / 2, t * t / 2]
}

function cholesky(A, n) {
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j]
    for (let k = 0; k < j; k++) d -= A[j * n + k] * A[j * n + k]
    if (d <= 1e-12) d = 1e-12
    const l = Math.sqrt(d)
    A[j * n + j] = l
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j]
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k]
      A[i * n + j] = s / l
    }
  }
}
function choleskySolve(L, n, b) {
  const y = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    let s = b[i]
    for (let k = 0; k < i; k++) s -= L[i * n + k] * y[k]
    y[i] = s / L[i * n + i]
  }
  const x = new Float64Array(n)
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i]
    for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k]
    x[i] = s / L[i * n + i]
  }
  return x
}

/**
 * Fit h(u, v) over [u0,u1]x[v0,v1] with nu x nv control heights. `weight(u, v, h)`
 * returns the sample weight (0 drops it). `lambda` scales a thin-plate penalty on
 * the control net; `symmetricU` mirrors samples about `symmetricU` in u.
 */
export function fitHeightField(sampled, [u0, u1, v0, v1], { nu, nv, lambda = 1, weight = null, mirrorU = null, mirrorV = null, stiffness = null }) {
  const du = (u1 - u0) / (nu - 3), dv = (v1 - v0) / (nv - 3)
  const n = nu * nv
  const A = new Float64Array(n * n), b = new Float64Array(n)
  let count = 0
  const add = (u, v, h, w) => {
    // Drop out-of-domain samples (including distant mirror images) instead of
    // clamping them onto the boundary knots, which distorts the centreline.
    if (u < u0 || u > u1 || v < v0 || v > v1) return
    const fu = clamp((u - u0) / du, 0, nu - 3 - 1e-9), fv = clamp((v - v0) / dv, 0, nv - 3 - 1e-9)
    const ku = Math.floor(fu), kv = Math.floor(fv)
    const bu = basis(fu - ku), bv = basis(fv - kv)
    const ids = [], ws = []
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) { ids.push((kv + j) * nu + ku + i); ws.push(bu[i] * bv[j]) }
    for (let p = 0; p < 16; p++) {
      b[ids[p]] += w * ws[p] * h
      for (let q = 0; q < 16; q++) A[ids[p] * n + ids[q]] += w * ws[p] * ws[q]
    }
    count += w
  }
  const { W, H, res } = sampled
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const h = sampled.h[y * W + x]
    if (!Number.isFinite(h)) continue
    const u = sampled.u0 + (x + 0.5) / res, v = sampled.v0 + (y + 0.5) / res
    if (u < u0 - du || u > u1 + du || v < v0 - dv || v > v1 + dv) continue
    const w = weight ? weight(u, v, h) : 1
    if (!(w > 0)) continue
    add(u, v, h, w)
    for (const m of [mirrorU].flat()) if (m !== null && m !== undefined) add(2 * m - u, v, h, w)
    if (mirrorV !== null) add(u, 2 * mirrorV - v, h, w)
  }
  // Thin-plate penalty on second differences of the control net.
  const reg = lambda * Math.max(1, count) / n
  const stencil = (terms) => {
    for (const [ia, wa] of terms) for (const [ib, wb] of terms) A[ia * n + ib] += reg * wa * wb
  }
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const id = j * nu + i
    // Optional stiffness multiplier over the domain, at this control point's knot centre.
    const k = stiffness ? Math.sqrt(stiffness(u0 + (i - 1) * du, v0 + (j - 1) * dv)) : 1
    if (i > 0 && i < nu - 1) stencil([[id - 1, k], [id, -2 * k], [id + 1, k]])
    if (j > 0 && j < nv - 1) stencil([[id - nu, k], [id, -2 * k], [id + nu, k]])
    if (i < nu - 1 && j < nv - 1) stencil([[id, 1], [id + 1, -1], [id + nu, -1], [id + nu + 1, 1]].map(([n, w]) => [n, w * 1.41 * k]))
    A[id * n + id] += reg * 1e-4
  }
  cholesky(A, n)
  const c = choleskySolve(A, n, b)
  const evaluate = (u, v) => {
    const fu = clamp((u - u0) / du, 0, nu - 3 - 1e-9), fv = clamp((v - v0) / dv, 0, nv - 3 - 1e-9)
    const ku = Math.floor(fu), kv = Math.floor(fv)
    const tu = fu - ku, tv = fv - kv
    const bu = basis(tu), bv = basis(tv), gu = basisD(tu), gv = basisD(tv)
    let h = 0, hu = 0, hv = 0
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
      const k = c[(kv + j) * nu + ku + i]
      h += k * bu[i] * bv[j]; hu += k * gu[i] * bv[j]; hv += k * bu[i] * gv[j]
    }
    // Linear extension beyond the domain keeps neighbouring panels continuous.
    const eu = u < u0 ? u - u0 : u > u1 ? u - u1 : 0
    const ev = v < v0 ? v - v0 : v > v1 ? v - v1 : 0
    return [h + (hu / du) * eu + (hv / dv) * ev, hu / du, hv / dv]
  }
  return { evaluate, controls: c, nu, nv, domain: [u0, u1, v0, v1] }
}

/** A fitted surface: point and analytic normal at frame parameters. */
export function surface(frame, field, { offset = null } = {}) {
  const at = (u, v) => {
    const [h] = field.evaluate(u, v)
    return frame.point(u, v, h + (offset ? offset(u, v) : 0))
  }
  return {
    frame, field,
    point: at,
    height: (u, v) => field.evaluate(u, v)[0] + (offset ? offset(u, v) : 0),
    normal: (u, v) => {
      const e = 0.05
      const pu = sub(at(u + e, v), at(u - e, v)), pv = sub(at(u, v + e), at(u, v - e))
      const n = norm(cross(pu, pv))
      const out = sub(frame.point(u, v, 1), frame.point(u, v, 0))
      return dot(n, out) < 0 ? mul(n, -1) : n
    },
  }
}

// ---------------------------------------------------------------------------
// Curves in a 2D frame domain.

/** Centripetal Catmull-Rom through control points, sampled at `step` spacing. */
export function spline(points, { closed = false, step = 0.5 } = {}) {
  const pts = points.map((p) => [...p])
  const n = pts.length
  if (n < 2) return pts
  const get = (i) => closed ? pts[(i + n) % n] : pts[clamp(i, 0, n - 1)]
  const out = []
  const segments = closed ? n : n - 1
  for (let i = 0; i < segments; i++) {
    const p0 = get(i - 1), p1 = get(i), p2 = get(i + 1), p3 = get(i + 2)
    const d = Math.hypot(p2[0] - p1[0], p2[1] - p1[1])
    const count = Math.max(1, Math.ceil(d / step))
    const t01 = Math.sqrt(Math.hypot(p1[0] - p0[0], p1[1] - p0[1])) || 1e-4
    const t12 = Math.sqrt(d) || 1e-4
    const t23 = Math.sqrt(Math.hypot(p3[0] - p2[0], p3[1] - p2[1])) || 1e-4
    for (let k = 0; k < count; k++) {
      const t = k / count
      const m1 = [0, 1].map((a) => (p1[a] - p0[a]) / t01 - (p2[a] - p0[a]) / (t01 + t12) + (p2[a] - p1[a]) / t12).map((x) => x * t12)
      const m2 = [0, 1].map((a) => (p2[a] - p1[a]) / t12 - (p3[a] - p1[a]) / (t12 + t23) + (p3[a] - p2[a]) / t23).map((x) => x * t12)
      const h00 = 2 * t ** 3 - 3 * t ** 2 + 1, h10 = t ** 3 - 2 * t ** 2 + t, h01 = -2 * t ** 3 + 3 * t ** 2, h11 = t ** 3 - t ** 2
      out.push([0, 1].map((a) => h00 * p1[a] + h10 * m1[a] + h01 * p2[a] + h11 * m2[a]))
    }
  }
  if (!closed) out.push([...pts[n - 1]])
  return out
}

/** Uniform Catmull-Rom through 3D points, about `step` apart. */
export function spline3(points, step = 1) {
  const out = []
  const get = (i) => points[clamp(i, 0, points.length - 1)]
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = get(i - 1), p1 = get(i), p2 = get(i + 1), p3 = get(i + 2)
    const count = Math.max(1, Math.ceil(Math.hypot(...sub(p2, p1)) / step))
    for (let k = 0; k < count; k++) {
      const t = k / count, t2 = t * t, t3 = t2 * t
      out.push([0, 1, 2].map((a) => 0.5 * (2 * p1[a] + (-p0[a] + p2[a]) * t + (2 * p0[a] - 5 * p1[a] + 4 * p2[a] - p3[a]) * t2 + (-p0[a] + 3 * p1[a] - 3 * p2[a] + p3[a]) * t3)))
    }
  }
  out.push([...points[points.length - 1]])
  return out
}

/** Join open curve pieces into one loop, dropping duplicated joints. */
export function chain(...pieces) {
  const out = []
  for (const piece of pieces) for (const p of piece) {
    const last = out[out.length - 1]
    if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) > 1e-6) out.push([p[0], p[1]])
  }
  if (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < 1e-6) out.pop()
  return out
}

export const signedArea = (loop) => loop.reduce((s, p, i) => {
  const q = loop[(i + 1) % loop.length]
  return s + p[0] * q[1] - q[0] * p[1]
}, 0) / 2

/** Drop loop points that deviate less than `tol` from their neighbours' chord, up to `maxEdge` long chords. */
export function simplifyLoop(loop, tol, maxEdge) {
  let pts = loop.slice()
  for (let pass = 0; pass < 12; pass++) {
    const keep = []
    let removed = 0
    for (let i = 0; i < pts.length; i++) {
      const a = keep.length ? keep[keep.length - 1] : pts[(i + pts.length - 1) % pts.length]
      const b = pts[i], c = pts[(i + 1) % pts.length]
      const dx = c[0] - a[0], dy = c[1] - a[1], l = Math.hypot(dx, dy)
      const dev = l > 0 ? Math.abs((b[0] - a[0]) * dy - (b[1] - a[1]) * dx) / l : 0
      if (pts.length - removed > 8 && i % 2 === pass % 2 && l < maxEdge && dev < tol) { removed++; continue }
      keep.push(b)
    }
    pts = keep
    if (!removed) break
  }
  return pts
}

/** Resample a closed loop at roughly `step` spacing, keeping sharp corners. */
export function resampleLoop(loop, step, cornerCos = 0.5) {
  const n = loop.length
  const corners = []
  for (let i = 0; i < n; i++) {
    const a = loop[(i + n - 1) % n], b = loop[i], c = loop[(i + 1) % n]
    const d1 = [b[0] - a[0], b[1] - a[1]], d2 = [c[0] - b[0], c[1] - b[1]]
    const l = Math.hypot(...d1) * Math.hypot(...d2)
    if (l > 0 && (d1[0] * d2[0] + d1[1] * d2[1]) / l < cornerCos) corners.push(i)
  }
  if (!corners.length) corners.push(0)
  const out = []
  for (let k = 0; k < corners.length; k++) {
    const from = corners[k], to = corners[(k + 1) % corners.length]
    const run = []
    for (let i = from; ; i = (i + 1) % n) {
      run.push(loop[i])
      if (i === to && run.length > 1) break
      if (run.length > n + 1) break
    }
    if (corners.length === 1) run.push(loop[from])
    const lengths = [0]
    for (let i = 1; i < run.length; i++) lengths.push(lengths[i - 1] + Math.hypot(run[i][0] - run[i - 1][0], run[i][1] - run[i - 1][1]))
    const total = lengths[lengths.length - 1]
    const count = Math.max(1, Math.round(total / step))
    let j = 0
    for (let s = 0; s < count; s++) {
      const at = s * total / count
      while (j < run.length - 2 && lengths[j + 1] < at) j++
      const t = (at - lengths[j]) / Math.max(1e-9, lengths[j + 1] - lengths[j])
      out.push([run[j][0] + (run[j + 1][0] - run[j][0]) * t, run[j][1] + (run[j + 1][1] - run[j][1]) * t])
    }
  }
  return out
}

/** Offset a closed loop by `d` along its in-plane normal (positive = outward for CCW). */
export function offsetLoop(loop, d, raw = false) {
  const n = loop.length
  const out = loop.map((p, i) => {
    const a = loop[(i + n - 1) % n], c = loop[(i + 1) % n]
    const t = [c[0] - a[0], c[1] - a[1]], l = Math.hypot(...t) || 1
    return [p[0] + t[1] / l * d, p[1] - t[0] / l * d]
  })
  return raw ? out : untangle(out)
}

/** Remove out-and-back spikes (curve pieces that overshoot their joint) and duplicate points. */
export function despike(loop, cos = -0.85) {
  let pts = loop.slice()
  for (let pass = 0; pass < 20; pass++) {
    let removed = 0
    const out = []
    for (let i = 0; i < pts.length; i++) {
      const a = out.length ? out[out.length - 1] : pts[(i + pts.length - 1) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length]
      const d1 = [b[0] - a[0], b[1] - a[1]], d2 = [c[0] - b[0], c[1] - b[1]]
      const l1 = Math.hypot(...d1), l2 = Math.hypot(...d2)
      if (l1 < 1e-6 || (l2 > 1e-9 && (d1[0] * d2[0] + d1[1] * d2[1]) / (l1 * l2) < cos)) { removed++; continue }
      out.push(b)
    }
    pts = out
    if (!removed || pts.length < 4) break
  }
  return pts
}

/** Remove small local self-intersection loops (offset swallowtails, overlapping joints). */
export function untangle(loop, window = 60) {
  let pts = loop.slice()
  const crossAt = (a, b, c, d) => {
    const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]]
    const den = r[0] * s[1] - r[1] * s[0]
    if (Math.abs(den) < 1e-12) return null
    const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den
    const u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den
    return t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9 ? [a[0] + r[0] * t, a[1] + r[1] * t] : null
  }
  for (let guard = 0; guard < 200; guard++) {
    const n = pts.length
    let fixed = false
    for (let i = 0; i < n && !fixed; i++) {
      for (let k = 2; k < Math.min(window, n - 1); k++) {
        const j = (i + k) % n
        if ((j + 1) % n === i) continue
        const x = crossAt(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])
        if (!x) continue
        // Drop the shorter side of the loop between the two crossing segments.
        const keep = []
        if (k <= n / 2) {
          for (let m = 0; m < n; m++) {
            const off = (m - i + n) % n
            if (off >= 1 && off <= k) continue
            keep.push(pts[m])
            if (m === i) keep.push(x)
          }
        } else {
          for (let m = (i + 1) % n, c = 0; c < k; m = (m + 1) % n, c++) keep.push(pts[m])
          keep.push(x)
        }
        pts = keep
        fixed = true
        break
      }
    }
    if (!fixed) break
  }
  return pts
}

export function insideLoop(loop, [x, y]) {
  let inside = false
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [xi, yi] = loop[i], [xj, yj] = loop[j]
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function distanceToLoop(loop, [x, y]) {
  let best = Infinity
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [ax, ay] = loop[j], [bx, by] = loop[i]
    const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy
    const t = l > 0 ? clamp(((x - ax) * dx + (y - ay) * dy) / l, 0, 1) : 0
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy))
  }
  return best
}

// ---------------------------------------------------------------------------
// Constrained Delaunay triangulation of a polygon with holes plus lattice points.

const orient = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
function inCircle(a, b, c, d) {
  const ax = a[0] - d[0], ay = a[1] - d[1], bx = b[0] - d[0], by = b[1] - d[1], cx = c[0] - d[0], cy = c[1] - d[1]
  return (ax * ax + ay * ay) * (bx * cy - cx * by) - (bx * bx + by * by) * (ax * cy - cx * ay) + (cx * cx + cy * cy) * (ax * by - bx * ay)
}

function earClip(points, ring) {
  const tris = []
  const idx = ring.slice()
  let guard = 0
  while (idx.length > 3 && guard++ < 100000) {
    let clipped = false
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length]
      const a = points[ia], b = points[ib], c = points[ic]
      if (orient(a, b, c) <= 1e-12) continue
      let blocked = false
      for (const j of idx) {
        if (j === ia || j === ib || j === ic) continue
        const p = points[j]
        if (p[0] === a[0] && p[1] === a[1] || p[0] === b[0] && p[1] === b[1] || p[0] === c[0] && p[1] === c[1]) continue
        if (orient(a, b, p) >= -1e-12 && orient(b, c, p) >= -1e-12 && orient(c, a, p) >= -1e-12) { blocked = true; break }
      }
      if (blocked) continue
      tris.push([ia, ib, ic])
      idx.splice(i, 1)
      clipped = true
      break
    }
    if (!clipped) {
      // Degenerate remainder: drop the flattest vertex.
      let worst = 0, value = Infinity
      for (let i = 0; i < idx.length; i++) {
        const o = Math.abs(orient(points[idx[(i + idx.length - 1) % idx.length]], points[idx[i]], points[idx[(i + 1) % idx.length]]))
        if (o < value) { value = o; worst = i }
      }
      idx.splice(worst, 1)
    }
  }
  if (idx.length === 3 && orient(points[idx[0]], points[idx[1]], points[idx[2]]) > 1e-12) tris.push(idx)
  return tris
}

/** Bridge holes into the outer ring (earcut's rightmost-vertex method). */
function bridge(points, outer, holes) {
  let ring = outer.slice()
  const ordered = holes.map((h) => ({ h, x: Math.max(...h.map((i) => points[i][0])) })).sort((a, b) => b.x - a.x)
  for (const { h } of ordered) {
    let hi = 0
    for (let i = 1; i < h.length; i++) if (points[h[i]][0] > points[h[hi]][0]) hi = i
    const m = points[h[hi]]
    // Nearest ring vertex visible from m that does not cross any ring edge.
    let best = -1, bestD = Infinity
    for (let k = 0; k < ring.length; k++) {
      const p = points[ring[k]]
      if (p[0] < m[0] - 1e-9) continue
      const d = (p[0] - m[0]) ** 2 + (p[1] - m[1]) ** 2
      if (d >= bestD) continue
      let crosses = false
      for (let e = 0; e < ring.length && !crosses; e++) {
        const a = points[ring[e]], b = points[ring[(e + 1) % ring.length]]
        if (ring[e] === ring[k] || ring[(e + 1) % ring.length] === ring[k]) continue
        if (orient(m, p, a) * orient(m, p, b) < 0 && orient(a, b, m) * orient(a, b, p) < 0) crosses = true
      }
      if (!crosses) { best = k; bestD = d }
    }
    if (best < 0) throw new Error('hole bridge failed')
    const rotated = [...h.slice(hi), ...h.slice(0, hi), h[hi]]
    ring = [...ring.slice(0, best + 1), ...rotated, ring[best], ...ring.slice(best + 1)]
  }
  return ring
}

/**
 * Triangulate a region in a 2D domain. outer is CCW or CW (normalized), holes
 * are loops. Boundary loops are resampled at `edge`; a hexagonal lattice at
 * `inner` spacing fills the interior. Returns points, triangles (CCW in the
 * domain) and boundary loops as point indices.
 */
export function triangulateRegion(outerLoop, holeLoops = [], { edge = 1, inner = 2.5, cornerCos = 0.5, tolerance = 0.03, maxEdge = null } = {}) {
  const points = []
  const loops = []
  const make = (loop, wantCCW) => {
    let l = simplifyLoop(despike(untangle(resampleLoop(despike(untangle(loop)), edge, cornerCos))), tolerance, maxEdge ?? edge * 3.5)
    if ((signedArea(l) > 0) !== wantCCW) l = l.reverse()
    const ids = l.map((p) => { points.push([p[0], p[1]]); return points.length - 1 })
    loops.push(ids)
    return ids
  }
  const outer = make(outerLoop, true)
  const holes = holeLoops.map((h) => make(h, false))
  const constrained = new Set()
  const key = (a, b) => a < b ? a * 1048576 + b : b * 1048576 + a
  for (const loop of loops) for (let i = 0; i < loop.length; i++) constrained.add(key(loop[i], loop[(i + 1) % loop.length]))
  const ring = bridge(points, outer, holes)
  let tris = earClip(points, ring)
  // Edge -> triangle map for cavity search.
  const alive = []
  const byEdge = new Map()
  const directed = (a, b) => a * 1048576 + b
  const addTri = (t) => {
    const id = alive.length
    alive.push(t)
    for (let i = 0; i < 3; i++) byEdge.set(directed(t[i], t[(i + 1) % 3]), id)
    return id
  }
  const removeTri = (id) => {
    const t = alive[id]
    for (let i = 0; i < 3; i++) if (byEdge.get(directed(t[i], t[(i + 1) % 3])) === id) byEdge.delete(directed(t[i], t[(i + 1) % 3]))
    alive[id] = null
  }
  for (const t of tris) addTri(t)
  // Legalize the ear-clipped mesh with Lawson flips before inserting points.
  const flipAll = () => {
    for (let pass = 0; pass < 400; pass++) {
      let flips = 0
      for (let id = 0; id < alive.length; id++) {
        const t = alive[id]
        if (!t) continue
        for (let i = 0; i < 3; i++) {
          const a = t[i], b = t[(i + 1) % 3], c = t[(i + 2) % 3]
          if (constrained.has(key(a, b))) continue
          const other = byEdge.get(directed(b, a))
          if (other === undefined || !alive[other]) continue
          const o = alive[other]
          const d = o.find((v) => v !== a && v !== b)
          if (inCircle(points[a], points[b], points[c], points[d]) <= 1e-9) continue
          if (orient(points[c], points[a], points[d]) <= 1e-12 || orient(points[d], points[b], points[c]) <= 1e-12) continue
          removeTri(id); removeTri(other)
          addTri([c, a, d]); addTri([d, b, c])
          flips++
          break
        }
      }
      if (!flips) break
    }
  }
  flipAll()
  // Interior lattice points with clearance from every boundary.
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1])
  const lo = [Math.min(...xs), Math.min(...ys)], hi = [Math.max(...xs), Math.max(...ys)]
  const rowStep = inner * Math.sqrt(3) / 2
  const outerPts = outerLoop, holePts = holeLoops
  let last = 0
  const locate = (p) => {
    for (let pass = 0; pass < 2; pass++) {
      const from = pass ? 0 : Math.max(0, last - 64)
      for (let id = from; id < alive.length; id++) {
        const t = alive[id]
        if (!t) continue
        const a = points[t[0]], b = points[t[1]], c = points[t[2]]
        if (orient(a, b, p) >= -1e-9 && orient(b, c, p) >= -1e-9 && orient(c, a, p) >= -1e-9) { last = id; return id }
      }
    }
    return -1
  }
  for (let row = 0, y = lo[1] + rowStep * 0.5; y < hi[1]; y += rowStep, row++) {
    for (let x = lo[0] + (row % 2 ? inner * 0.5 : 0); x < hi[0]; x += inner) {
      const p = [x, y]
      if (!insideLoop(outerPts, p) || holePts.some((h) => insideLoop(h, p))) continue
      const clearance = Math.min(distanceToLoop(outerPts, p), ...holePts.map((h) => distanceToLoop(h, p)))
      if (clearance < Math.max(edge * 0.75, inner * 0.45)) continue
      const start = locate(p)
      if (start < 0) continue
      const pi = points.length
      points.push(p)
      // Bowyer-Watson cavity bounded by constrained edges.
      const cavity = new Set([start]), stack = [start]
      while (stack.length) {
        const id = stack.pop()
        const t = alive[id]
        for (let i = 0; i < 3; i++) {
          const a = t[i], b = t[(i + 1) % 3]
          if (constrained.has(key(a, b))) continue
          const other = byEdge.get(directed(b, a))
          if (other === undefined || cavity.has(other) || !alive[other]) continue
          const o = alive[other]
          if (inCircle(points[o[0]], points[o[1]], points[o[2]], p) > 1e-9) { cavity.add(other); stack.push(other) }
        }
      }
      const boundary = []
      for (const id of cavity) {
        const t = alive[id]
        for (let i = 0; i < 3; i++) {
          const a = t[i], b = t[(i + 1) % 3]
          const other = byEdge.get(directed(b, a))
          if (other === undefined || !cavity.has(other)) boundary.push([a, b])
        }
      }
      if (boundary.some(([a, b]) => orient(points[a], points[b], p) <= 1e-9)) { points.pop(); continue }
      for (const id of cavity) removeTri(id)
      for (const [a, b] of boundary) addTri([a, b, pi])
    }
  }
  // Light Laplacian relaxation of lattice points keeps triangles even near the boundary.
  const firstInterior = loops.reduce((n, l) => n + l.length, 0)
  for (let iter = 0; iter < 3; iter++) {
    const sum = new Map()
    for (const t of alive) if (t) for (let i = 0; i < 3; i++) {
      const v = t[i]
      if (v < firstInterior) continue
      for (const w of [t[(i + 1) % 3], t[(i + 2) % 3]]) {
        const s = sum.get(v) ?? [0, 0, 0]
        s[0] += points[w][0]; s[1] += points[w][1]; s[2]++
        sum.set(v, s)
      }
    }
    for (const [v, [sx, sy, c]] of sum) {
      const target = [sx / c, sy / c]
      const old = points[v]
      points[v] = [old[0] * 0.5 + target[0] * 0.5, old[1] * 0.5 + target[1] * 0.5]
    }
    // Undo moves that fold a triangle.
    for (const t of alive) if (t && orient(points[t[0]], points[t[1]], points[t[2]]) <= 1e-9) {
      for (const v of t) if (v >= firstInterior && sum.has(v)) {
        const [sx, sy, c] = sum.get(v)
        points[v] = [2 * points[v][0] - sx / c, 2 * points[v][1] - sy / c]
      }
    }
  }
  flipAll()
  tris = alive.filter(Boolean).filter((t) => orient(points[t[0]], points[t[1]], points[t[2]]) > 1e-10)
  return { points, triangles: tris, loops }
}

// ---------------------------------------------------------------------------
// Mesh assembly with HMS1 tags.

export const LAYER = Object.freeze({ BODY_PAINT: 0, GLASS: 1, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4, CABIN_SHELL: 5, BADGE_PLATE: 6 })
export const SUBROLE = Object.freeze({ GENERIC: 0, LAMP_FL: 1, LAMP_FR: 2, LAMP_RL: 3, LAMP_RR: 4, ROUNDEL: 5, PLATE_FRONT: 6, PLATE_REAR: 7, FRIT: 8, GRILLE_INTAKE: 9 })

export function createMesh({ mid }) {
  const vertices = [] // x y z nx ny nz u v
  const tags = [] // layer flags subrole part
  const triangles = [] // [a, b, c, layer, subrole, part, chartKey]
  const charts = new Map()
  const mesh = {
    mid, vertices, tags, triangles, charts,
    vertex(p, n, uv, layer, subrole, part, flags = 0) {
      if (!(part >= 0 && part <= MAX_HERO_PART_ID)) throw new Error(`hero part ${part} is outside 0..${MAX_HERO_PART_ID}`)
      // Vertices on the mirror plane take an exactly symmetric normal.
      if (Math.abs(p[2] - mid) < 1e-4 && Math.abs(n[2]) < 0.5) n = norm([n[0], n[1], 0])
      vertices.push(p[0], p[1], p[2], n[0], n[1], n[2], uv[0], uv[1])
      tags.push(layer, flags, subrole, part)
      return vertices.length / 8 - 1
    },
    triangle(a, b, c, chart = null) {
      triangles.push([a, b, c, chart])
    },
    /** Add a triangle wound so its geometric normal follows its corner normals. */
    oriented(a, b, c, chart = null) {
      const P = (i) => [vertices[i * 8], vertices[i * 8 + 1], vertices[i * 8 + 2]]
      const g = cross(sub(P(b), P(a)), sub(P(c), P(a)))
      let s = 0
      for (const i of [a, b, c]) s += g[0] * vertices[i * 8 + 3] + g[1] * vertices[i * 8 + 4] + g[2] * vertices[i * 8 + 5]
      triangles.push(s >= 0 ? [a, b, c, chart] : [a, c, b, chart])
    },
    /** Register a detail chart: local [0,1]^2 coordinates map into its own atlas rectangle. */
    chart(name, layer, subrole) {
      if (!charts.has(name)) charts.set(name, { name, layer, subrole, index: charts.size })
      return charts.get(name)
    },
    /** Mirror every triangle created since `from` across z = mid, flipping winding, charts and parts. */
    mirror(from, rename = (c) => c, parts = {}) {
      const map = new Map()
      const end = triangles.length
      const copy = (id, chart) => {
        const key = id * 2 + (chart ? 1 : 0)
        if (map.has(key)) return map.get(key)
        const o = id * 8
        const t = tags.slice(id * 4, id * 4 + 4)
        // Chart-local u runs across the car, so the mirrored chart reads it backwards.
        const u = chart ? 1 - vertices[o + 6] : vertices[o + 6]
        const n = mesh.vertex([vertices[o], vertices[o + 1], 2 * mid - vertices[o + 2]],
          [vertices[o + 3], vertices[o + 4], -vertices[o + 5]], [u, vertices[o + 7]], t[0], t[2], parts[t[3]] ?? t[3], t[1])
        map.set(key, n)
        return n
      }
      for (let i = from; i < end; i++) {
        const [a, b, c, chart] = triangles[i]
        const renamed = rename(chart)
        const ids = [copy(a, chart), copy(c, chart), copy(b, chart)]
        if (renamed && renamed !== chart) for (const id of ids) {
          tags[id * 4 + 2] = renamed.subrole
          tags[id * 4] = renamed.layer
        }
        triangles.push([ids[0], ids[1], ids[2], renamed])
      }
      return map
    },
  }
  return mesh
}

/**
 * Emit a trimmed panel of `surf`. outline/holes are loops in the surface's
 * (u, v) domain. Options: layer, subrole, part, chart (local uv function),
 * edge/inner spacing, roll (rolled edge radius), depth (flange depth) and
 * flangeLayer. Returns { first, boundary } where boundary lists loops of
 * { id, p, n, o } (position, normal, outward in-surface direction).
 */
export function emitPanel(mesh, surf, outline, holes, opts) {
  const { layer, subrole = 0, part, chart = null, local = null, edge = 1.2, inner = 2.6, roll = 0, depth = 0, flangeLayer = LAYER.TRIM_MATTE,
    flangeHoles = true, flangeOuter = true, offset = 0, cornerCos = 0.5, normal: normalOverride = null, flip = false, noFlange = null } = opts
  const first = mesh.triangles.length
  const tri = triangulateRegion(outline, holes, { edge, inner, cornerCos, maxEdge: opts.maxEdge ?? null })
  const uvOf = (u, v, p) => local ? local(u, v, p) : [0.02, 0.02]
  const pos = (u, v) => {
    const p = surf.point(u, v)
    if (!offset) return p
    return add(p, surf.normal(u, v), offset)
  }
  const ids = tri.points.map(([u, v]) => {
    const p = pos(u, v)
    const n = normalOverride ? normalOverride(u, v, p) : surf.normal(u, v)
    return mesh.vertex(p, flip ? mul(n, -1) : n, uvOf(u, v, p), layer, subrole, part)
  })
  // Orient triangles so their geometric normal follows the surface normal.
  const orientTri = (a, b, c) => {
    const pa = mesh.vertices.slice(a * 8, a * 8 + 3), pb = mesh.vertices.slice(b * 8, b * 8 + 3), pc = mesh.vertices.slice(c * 8, c * 8 + 3)
    const g = cross(sub(pb, pa), sub(pc, pa))
    const nn = [0, 1, 2].map((k) => mesh.vertices[a * 8 + 3 + k] + mesh.vertices[b * 8 + 3 + k] + mesh.vertices[c * 8 + 3 + k])
    return dot(g, nn) >= 0 ? [a, b, c] : [a, c, b]
  }
  for (const [a, b, c] of tri.triangles) {
    const [x, y, z] = orientTri(ids[a], ids[b], ids[c])
    mesh.triangle(x, y, z, chart)
  }
  const boundary = tri.loops.map((loop, li) => loop.map((k, i) => {
    const [u, v] = tri.points[k]
    const prev = tri.points[loop[(i + loop.length - 1) % loop.length]], next = tri.points[loop[(i + 1) % loop.length]]
    // Outer loops are CCW and holes CW, so the outward domain normal is (dy, -dx) for both.
    const t2 = [next[0] - prev[0], next[1] - prev[1]]
    const l = Math.hypot(...t2) || 1
    const od = [t2[1] / l, -t2[0] / l]
    const p = mesh.vertices.slice(ids[k] * 8, ids[k] * 8 + 3)
    const n = mesh.vertices.slice(ids[k] * 8 + 3, ids[k] * 8 + 6)
    const q = pos(u + od[0] * 0.2, v + od[1] * 0.2)
    let o = sub(q, p)
    o = norm(sub(o, mul(n, dot(o, n))))
    return { id: ids[k], u, v, p, n, o, hole: li > 0 }
  }))
  if (roll > 0 || depth > 0) {
    for (const loop of boundary) {
      if (loop[0].hole ? !flangeHoles : !flangeOuter) continue
      const rows = loop.map(({ id, p, n, o }) => {
        const uv = mesh.vertices.slice(id * 8 + 6, id * 8 + 8)
        // Rolled edge: quarter round from the panel face down into the recessed flange.
        const c = add(p, n, -roll)
        const n1 = norm(add(n, o))
        const r1 = add(c, n1, roll)
        const r2 = add(c, o, roll)
        const bottom = add(add(r2, n, -depth), o, GAP_CLOSE)
        return {
          skip: noFlange ? noFlange(p) : false,
          ids: [id, mesh.vertex(r1, n1, uv, layer, subrole, part), mesh.vertex(r2, o, genericFlangeUv(r2), flangeLayer, 0, part),
            mesh.vertex(bottom, o, genericFlangeUv(bottom), flangeLayer, 0, part)],
        }
      })
      for (let i = 0; i < rows.length; i++) {
        const a = rows[i], b = rows[(i + 1) % rows.length]
        if (a.skip && b.skip) continue
        const quad = (r, s, ch) => {
          const [x, y, z] = orientTri(a.ids[r], b.ids[r], b.ids[s]); mesh.triangle(x, y, z, ch)
          const [x2, y2, z2] = orientTri(a.ids[r], b.ids[s], a.ids[s]); mesh.triangle(x2, y2, z2, ch)
        }
        quad(0, 1, chart)
        quad(2, 3, null)
      }
      // The wall top shares the roll end position in the flange layer.
      for (const { ids } of rows) mesh.vertices.splice(ids[2] * 8, 3, ...mesh.vertices.slice(ids[1] * 8, ids[1] * 8 + 3))
    }
  }
  return { first, boundary, ids, tri, triangles: mesh.triangles.length - first }
}
const GAP_CLOSE = 0.08
const genericFlangeUv = (p) => [(p[0] + p[2] * 0.5) / 300, (p[1] + p[2] * 0.3) / 120]

// ---------------------------------------------------------------------------
// Primitive helpers for small parts.

/** Sweep a closed 2D profile (in the (n, b) plane) along a 3D polyline. */
export function sweep(mesh, path, profile, { layer, subrole = 0, part, closedPath = false, up = [0, 1, 0], capEnds = true, chart = null, local = null }) {
  const frames = path.map((p, i) => {
    const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)]
    const t = norm(closedPath ? sub(path[(i + 1) % path.length], path[(i + path.length - 1) % path.length]) : sub(b, a))
    let nn = norm(sub(up, mul(t, dot(up, t))))
    if (Math.hypot(...nn) < 0.5) nn = norm(cross(t, [0, 0, 1]))
    const bb = cross(t, nn)
    return { p, t, n: nn, b: bb }
  })
  const ccw = signedArea(profile) > 0
  const rings = frames.map(({ p, n, b }, i) => profile.map(([x, y], k) => {
    const pos = add(add(p, n, x), b, y)
    const prev = profile[(k + profile.length - 1) % profile.length], next = profile[(k + 1) % profile.length]
    const tx = next[0] - prev[0], ty = next[1] - prev[1]
    const out = mul(norm(add(mul(n, ty), b, -tx)), ccw ? 1 : -1)
    const uv = local ? local(i / (path.length - 1), k / profile.length) : [0.02, 0.02]
    return mesh.vertex(pos, out, uv, layer, subrole, part)
  }))
  const segs = closedPath ? path.length : path.length - 1
  for (let i = 0; i < segs; i++) {
    const r0 = rings[i], r1 = rings[(i + 1) % rings.length]
    for (let k = 0; k < profile.length; k++) {
      const k1 = (k + 1) % profile.length
      mesh.oriented(r0[k], r1[k], r1[k1], chart); mesh.oriented(r0[k], r1[k1], r0[k1], chart)
    }
  }
  if (capEnds && !closedPath) {
    for (const [end, dir] of [[0, -1], [path.length - 1, 1]]) {
      const { p, t } = frames[end]
      const nrm = mul(t, dir)
      const centre = mesh.vertex(add(p, [0, 0, 0]), nrm, [0.02, 0.02], layer, subrole, part)
      const ring = profile.map((_, k) => mesh.vertex(mesh.vertices.slice(rings[end][k] * 8, rings[end][k] * 8 + 3), nrm, [0.02, 0.02], layer, subrole, part))
      for (let k = 0; k < ring.length; k++) {
        const k1 = (k + 1) % ring.length
        mesh.oriented(centre, ring[k], ring[k1], chart)
      }
    }
  }
  return rings
}

/** Structured grid from a point function f(i/nu, j/nv) -> {p, n, uv}. */
export function gridPatch(mesh, nu, nv, f, { layer, subrole = 0, part, chart = null, flip = false, closedU = false, orient = true }) {
  const ids = []
  const cu = closedU ? nu : nu + 1
  for (let j = 0; j <= nv; j++) for (let i = 0; i < cu; i++) {
    const { p, n, uv } = f(i / nu, j / nv)
    ids.push(mesh.vertex(p, n, uv ?? [0.02, 0.02], layer, subrole, part))
  }
  const at = (i, j) => ids[j * cu + (i % cu)]
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1)
    if (orient) { mesh.oriented(a, b, c, chart); mesh.oriented(a, c, d, chart) }
    else if (flip) { mesh.triangle(a, c, b, chart); mesh.triangle(a, d, c, chart) }
    else { mesh.triangle(a, b, c, chart); mesh.triangle(a, c, d, chart) }
  }
  return ids
}

// ---------------------------------------------------------------------------
// HMS1 assembly: group triangles by layer and subrole, place detail charts.

const ATLAS_SIDE = 128
export function assembleHms(mesh) {
  // Detail charts get disjoint atlas rectangles in a 4-column layout below a generic texel block.
  const charts = [...mesh.charts.values()].sort((a, b) => a.index - b.index)
  const rects = new Map()
  const cols = 4, cell = 30, pad = 2
  charts.forEach((c, i) => {
    const x = (i % cols) * (cell + pad) + pad, y = 8 + Math.floor(i / cols) * (cell + pad)
    if (y + cell > ATLAS_SIDE) throw new Error('hero detail charts exceed the atlas')
    rects.set(c, [x / ATLAS_SIDE, y / ATLAS_SIDE, cell / ATLAS_SIDE, cell / ATLAS_SIDE])
  })
  const vertices = Float32Array.from(mesh.vertices)
  const tags = Uint8Array.from(mesh.tags)
  // Detail triangles carry local [0,1]^2 coordinates: map into their chart rectangle.
  const mapped = new Set()
  for (const [a, b, c, chart] of mesh.triangles) {
    if (!chart) continue
    const r = rects.get(chart)
    for (const id of [a, b, c]) {
      if (mapped.has(id)) continue
      mapped.add(id)
      const u = clamp(vertices[id * 8 + 6], 0, 1), v = clamp(vertices[id * 8 + 7], 0, 1)
      vertices[id * 8 + 6] = r[0] + u * r[2]
      vertices[id * 8 + 7] = r[1] + v * r[3]
    }
  }
  // HMS1 rejects detail triangles whose quantized UVs are collinear. Such slivers
  // (rolled rims, ears along one boundary) fall back to the generic subrole on
  // duplicated corners, which keeps their layer, part and shading.
  const extraV = [], extraT = []
  const generic = new Map()
  const q = (id, k) => Math.round(clamp(vertices[id * 8 + 6 + k], 0, 1) * 65535)
  let demoted = 0
  const triangles = mesh.triangles.map(([a, b, c, chart]) => {
    if (!tags[a * 4 + 2]) return [a, b, c]
    const area = (q(b, 0) - q(a, 0)) * (q(c, 1) - q(a, 1)) - (q(b, 1) - q(a, 1)) * (q(c, 0) - q(a, 0))
    if (area !== 0) return [a, b, c]
    demoted++
    return [a, b, c].map((id) => {
      if (!generic.has(id)) {
        generic.set(id, vertices.length / 8 + extraV.length / 8)
        extraV.push(...vertices.subarray(id * 8, id * 8 + 8))
        extraT.push(tags[id * 4], tags[id * 4 + 1], 0, tags[id * 4 + 3])
      }
      return generic.get(id)
    })
  })
  const allV = new Float32Array(vertices.length + extraV.length)
  allV.set(vertices); allV.set(extraV, vertices.length)
  const allT = new Uint8Array(tags.length + extraT.length)
  allT.set(tags); allT.set(extraT, tags.length)
  return finishHms(allV, allT, triangles, charts, rects, demoted)
}
function finishHms(vertices, tags, triangleList, charts, rects, demoted) {
  const groups = new Map()
  const layers = Array.from({ length: 7 }, () => ({ triangles: 0, vertices: 0 }))
  const parts = new Map()
  for (const [a, b, c] of triangleList) {
    const layer = tags[a * 4], subrole = tags[a * 4 + 2], part = tags[a * 4 + 3]
    for (const id of [b, c]) {
      if (tags[id * 4] !== layer || tags[id * 4 + 2] !== subrole || tags[id * 4 + 3] !== part) {
        throw new Error(`hero triangle mixes layer/subrole/part tags (${layer}/${subrole}/${part} vs ${tags[id * 4]}/${tags[id * 4 + 2]}/${tags[id * 4 + 3]})`)
      }
    }
    const key = layer * 10 + subrole
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(a, b, c)
    parts.set(part, (parts.get(part) ?? 0) + 1)
  }
  const ranges = [], indices = []
  for (const [key, group] of [...groups].sort(([a], [b]) => a - b)) {
    const layer = Math.floor(key / 10)
    layers[layer].triangles += group.length / 3
    ranges.push(indices.length, group.length, layer, key % 10)
    for (const i of group) indices.push(i)
  }
  for (let i = 0; i < tags.length; i += 4) layers[tags[i]].vertices++
  if (vertices.length / 8 > 65535) throw new Error('hero mesh exceeds 16-bit indices')
  for (let i = 0; i < vertices.length; i += 8) {
    const bad = !vertices.subarray(i, i + 8).every(Number.isFinite) || Math.hypot(vertices[i + 3], vertices[i + 4], vertices[i + 5]) < 1e-6
      || vertices[i + 6] < 0 || vertices[i + 6] > 1 || vertices[i + 7] < 0 || vertices[i + 7] > 1
    if (bad) throw new Error(`hero vertex ${i / 8} is invalid (${Array.from(vertices.subarray(i, i + 8)).map((v) => v.toFixed(3)).join(',')}; tags ${Array.from(tags.subarray(i / 2, i / 2 + 4))})`)
  }
  const atlas = new Uint8Array(ATLAS_SIDE * ATLAS_SIDE * 4)
  for (let i = 0; i < atlas.length; i += 4) atlas.set([128, 128, 128, 217], i)
  const detailCharts = charts.map((c) => {
    const [x, y, w, h] = rects.get(c)
    return [c.layer, c.subrole, x, y, w, h]
  })
  return {
    vertices, tags, ranges: Uint32Array.from(ranges), indices: Uint16Array.from(indices), atlas, layers, detailCharts, demoted,
    parts: Object.fromEntries([...parts].sort(([a], [b]) => a - b)),
  }
}
