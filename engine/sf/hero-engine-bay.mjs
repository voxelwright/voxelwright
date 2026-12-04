// Reusable procedural 3D engine bay (HERO_PART_ID.ENGINE_BAY = 9) and wheel-house
// arch liners / undertray sealing for curve-sliced multi-part hero vehicles (#584).
// Parameterized by bay box and wheel wells so Cars #2-#11 share the exact same builder.
import { HERO_PART_ID } from '../page/hero-limits.mjs'

const TRIM_MATTE = 2
const CHROME_METAL = 3

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2])
  return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 1, 0]
}

function spline2(pts, step = 1.1) {
  const out = []
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1]
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step))
    for (let k = 0; k < n; k++) {
      const t = k / n
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
    }
  }
  out.push(pts[pts.length - 1])
  return out
}

function spline3(pts, step = 1.2) {
  const out = []
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1]
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / step))
    for (let k = 0; k < n; k++) {
      const t = k / n
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t])
    }
  }
  out.push(pts[pts.length - 1])
  return out
}

function createBuilder() {
  const vertices = []
  const triangles = []
  const gridPatch = (nu, nv, fn, { layer, part, closedU = false, flip = false }) => {
    const cols = closedU ? nu : nu + 1
    const base = vertices.length
    for (let j = 0; j <= nv; j++) {
      for (let i = 0; i < cols; i++) {
        const { p, n } = fn(i / nu, j / nv)
        vertices.push({
          p: [Math.f16round(p[0]), Math.f16round(p[1]), Math.f16round(p[2])],
          n: norm(n),
          layer,
          part,
        })
      }
    }
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const i1 = closedU ? (i + 1) % nu : i + 1
        const a = base + j * cols + i
        const b = base + j * cols + i1
        const c = base + (j + 1) * cols + i1
        const d = base + (j + 1) * cols + i
        if (flip) {
          triangles.push({ ids: [a, c, b], layer, part }, { ids: [a, d, c], layer, part })
        } else {
          triangles.push({ ids: [a, b, c], layer, part }, { ids: [a, c, d], layer, part })
        }
      }
    }
  }
  const sweep = (path, profile, { layer, part, up = [0, 1, 0] }) => {
    const m = profile.length
    gridPatch(m, path.length - 1, (u, v) => {
      const idx = Math.round(v * (path.length - 1))
      const p = path[idx]
      const prev = path[Math.max(0, idx - 1)]
      const next = path[Math.min(path.length - 1, idx + 1)]
      const tan = norm(sub(next, prev))
      let side = cross(tan, up)
      if (dot(side, side) < 1e-6) side = cross(tan, [0, 0, 1])
      side = norm(side)
      const bin = norm(cross(side, tan))
      const [pu, pv] = profile[Math.round(u * m) % m]
      const pos = add(add(p, side, pu), bin, pv)
      const n = norm(add(side.map((x) => x * pu), bin, pv))
      return { p: pos, n }
    }, { layer, part, closedU: true })
  }
  return { vertices, triangles, gridPatch, sweep }
}

/**
 * Build a reusable procedural 3D inline-6 engine bay tagged with `HERO_PART_ID.ENGINE_BAY`.
 * Coordinates are in fine cells; scales cleanly from the Richter K3 reference bay box
 * `x = [138.6, 177.2], y = [15.5, 38.6], mid = 46, halfW = 27.5`.
 */
export function buildHeroEngineBay({
  x0 = 138.6,
  x1 = 177.2,
  y0 = 15.5,
  y1 = 38.6,
  mid = 46,
  halfW = 27.5,
  part = HERO_PART_ID.ENGINE_BAY,
} = {}) {
  const b = createBuilder()
  const sx = (x1 - x0) / (177.2 - 138.6)
  const sy = (y1 - y0) / (38.6 - 15.5)
  const sz = halfW / 27.5
  const rx = (x) => x0 + (x - 138.6) * sx
  const ry = (y) => y0 + (y - 15.5) * sy
  const rz = (dz) => mid + dz * sz

  const box = (lo, hi, layer, r = 0.6) => {
    const a = [rx(lo[0]), ry(lo[1]), rz(lo[2])]
    const d = [rx(hi[0]), ry(hi[1]), rz(hi[2])]
    const c = [0, 1, 2].map((i) => (a[i] + d[i]) * 0.5)
    const h = [0, 1, 2].map((i) => Math.max(0.1, (d[i] - a[i]) * 0.5))
    const e = clamp(r, 0.15, 1)
    const sg = (x) => Math.sign(x) * Math.abs(x) ** e
    b.gridPatch(6, 3, (i, j) => {
      const th = i * Math.PI * 2, ph = -Math.PI / 2 + j * Math.PI
      const dir = [sg(Math.cos(ph)) * sg(Math.cos(th)), sg(Math.sin(ph)), sg(Math.cos(ph)) * sg(Math.sin(th))]
      return { p: c.map((v, k) => v + h[k] * dir[k]), n: norm(dir.map((v, k) => v / h[k])) }
    }, { layer, part, closedU: true })
  }

  // Inline-6 block, sump, ribbed valve cover, 6 curved intake runners, and plenum.
  box([147, 17.5, -9.5], [167, 30, 6], TRIM_MATTE, 0.35)
  box([146.5, 15.5, -8], [168, 18, 5], TRIM_MATTE, 0.3)
  box([148, 29.6, -8.2], [166.5, 32.6, 4.6], CHROME_METAL, 0.3)
  for (let x = 150; x < 166; x += 4.8) box([x, 32.2, -7.4], [x + 0.6, 33.0, 3.8], CHROME_METAL, 0.6)
  for (let k = 0; k < 6; k++) {
    const x = rx(149.6 + k * 2.9)
    const runner = spline2([[0, 0], [2.2, 2.6], [5.6, 2.8], [8.6, 0.8]], 1.4)
      .map(([u, v]) => [x, ry(30 + v), rz(5.6 + u)])
    b.sweep(runner, [[0.55 * sx, 0], [0, 0.55 * sy], [-0.55 * sx, 0], [0, -0.55 * sy]], { layer: CHROME_METAL, part, up: [1, 0, 0] })
  }
  box([147, 25, 13.6], [167, 31, 18.4], TRIM_MATTE, 0.4)

  // Twin strut towers and cross-bay strut brace.
  for (const dz of [-22.5, 22.5]) {
    const zc = rz(dz)
    b.gridPatch(12, 2, (i, j) => {
      const a = i * Math.PI * 2, rad = (3.4 - j * 0.4) * Math.min(sx, sz)
      return { p: [rx(145) + Math.cos(a) * rad, ry(24 + j * 13.4), zc + Math.sin(a) * rad], n: [Math.cos(a), 0, Math.sin(a)] }
    }, { layer: TRIM_MATTE, part, closedU: true })
  }
  b.sweep([[rx(145), ry(38.4), rz(-22.5)], [rx(143.6), ry(38.6), rz(0)], [rx(145), ry(38.4), rz(22.5)]],
    [[0.7 * sx, 0.4 * sy], [-0.7 * sx, 0.4 * sy], [-0.7 * sx, -0.4 * sy], [0.7 * sx, -0.4 * sy]],
    { layer: CHROME_METAL, part, up: [0, 1, 0] })

  // Recessed dark finned radiator core + outer header/side tanks + twin fan shroud ribs + front subframe crossmember.
  // Recessed core sits cleanly behind the outer header rails so wrecks show structural radiator detail (never a flat box wall).
  box([173.8, 17.4, -19.2], [175.3, 32.4, 19.2], TRIM_MATTE, 0.25)
  // Upper radiator support rail, lower front subframe crossmember, and left/right vertical side tanks.
  box([175.0, 32.2, -22.2], [177.0, 34.0, 22.2], TRIM_MATTE, 0.20)
  box([175.0, 15.2, -23.0], [177.0, 17.6, 23.0], TRIM_MATTE, 0.20)
  box([174.8, 17.0, -22.2], [176.6, 32.8, -19.0], TRIM_MATTE, 0.22)
  box([174.8, 17.0, 19.0], [176.6, 32.8, 22.2], TRIM_MATTE, 0.22)
  // Horizontal radiator louver ribs & central vertical tie-bar across the recessed front core face.
  for (let ry = 19.6; ry <= 30.2; ry += 2.65) {
    box([175.1, ry - 0.35, -19.2], [176.1, ry + 0.35, 19.2], TRIM_MATTE, 0.35)
  }
  box([175.0, 17.2, -1.0], [176.3, 32.6, 1.0], TRIM_MATTE, 0.25)
  // Twin recessed cooling fan shroud rings inside the radiator bay.
  for (const dz of [-9.6, 9.6]) {
    const zc = rz(dz)
    const yc = ry(24.9)
    b.gridPatch(10, 1, (i, j) => {
      const a = i * Math.PI * 2
      const rad = (5.6 - j * 1.1) * Math.min(sy, sz)
      return {
        p: [rx(175.2 + (1 - j) * 0.7), yc + Math.sin(a) * rad, zc + Math.cos(a) * rad],
        n: [0.85, Math.sin(a) * 0.5, Math.cos(a) * 0.5],
      }
    }, { layer: TRIM_MATTE, part, closedU: true })
  }
  // Battery, airbox, hoses, firewall, and inner fender aprons.
  box([139.4, 31, 15], [145.4, 38, 24], TRIM_MATTE, 0.3)
  box([167.5, 29, -24], [174, 36, -13], TRIM_MATTE, 0.45)
  b.sweep(spline3([[rx(173.5), ry(22), rz(-12)], [rx(170), ry(20), rz(-10)], [rx(167), ry(21), rz(-8.6)]], 1.4),
    [[0.8, 0], [0, 0.8], [-0.8, 0], [0, -0.8]], { layer: TRIM_MATTE, part, up: [0, 1, 0] })
  b.sweep(spline3([[rx(173.5), ry(31), rz(12)], [rx(170.5), ry(33), rz(9)], [rx(167.5), ry(31.5), rz(6.2)]], 1.4),
    [[0.8, 0], [0, 0.8], [-0.8, 0], [0, -0.8]], { layer: TRIM_MATTE, part, up: [0, 1, 0] })
  b.gridPatch(4, 3, (i, j) => ({ p: [rx(138.6), ry(16 + 21 * j), rz(-25 + 50 * i)], n: [1, 0, 0] }), { layer: TRIM_MATTE, part })
  // Dark lower chassis subframe crossmember beneath the inline-6 so cleaved engine bays sit on solid framing.
  box([141.5, 14.2, -23.5], [174.5, 16.0, 23.5], TRIM_MATTE, 0.2)
  // Double-sided dark inner fender aprons tucked strictly inside the exterior hood & fender envelope.
  for (const side of [-1, 1]) {
    b.gridPatch(5, 2, (i, j) => ({
      p: [rx(139 + 33 * i), ry(15.2 + (18.8 - 3.6 * i) * j), rz(side * (24.6 - 2.6 * j - 1.8 * i))],
      n: [0, 0.15, -side],
    }), { layer: TRIM_MATTE, part, flip: side < 0 })
    b.gridPatch(5, 2, (i, j) => ({
      p: [rx(139 + 33 * i), ry(15.2 + (18.8 - 3.6 * i) * j), rz(side * (24.8 - 2.6 * j - 1.8 * i))],
      n: [0, 0.15, side],
    }), { layer: TRIM_MATTE, part, flip: side > 0 })
  }

  return { vertices: b.vertices, triangles: b.triangles }
}

/**
 * Continuous dark TRIM_MATTE wheel-house arch liners & inner wheel-well baffles
 * across all four wheel wells (closes arch gaps without altering exterior silhouette).
 */
export function buildHeroWheelArchLiners({
  wells,
  mid = 46,
  innerOffset = 21.5,
  outerOffset = 31.8,
  archPad = 0.95,
  part = HERO_PART_ID.BODY,
} = {}) {
  const b = createBuilder()
  for (const w of wells) {
    const r = w.r + archPad
    for (const side of [-1, 1]) {
      const zIn = mid + side * innerOffset
      const zOut = mid + side * outerOffset
      // Curved wheel-house arch liner facing inward toward the tire.
      b.gridPatch(18, 2, (i, j) => {
        const a = (-14 + 208 * i) * Math.PI / 180
        const z = zIn + (zOut - zIn) * j
        return {
          p: [w.x + Math.cos(a) * r, w.y + Math.sin(a) * r, z],
          n: [-Math.cos(a), -Math.sin(a), 0],
        }
      }, { layer: TRIM_MATTE, part, flip: side < 0 })
      // Upper/outer dark arch liner skin (inset 0.15 cells toward the tire so it never pokes through exterior paint).
      b.gridPatch(14, 1, (i, j) => {
        const a = (-14 + 208 * i) * Math.PI / 180
        const z = zIn + (zOut - zIn) * j
        const rTop = r - 0.15
        return {
          p: [w.x + Math.cos(a) * rTop, w.y + Math.sin(a) * rTop, z],
          n: [Math.cos(a), Math.sin(a), 0],
        }
      }, { layer: TRIM_MATTE, part, flip: side > 0 })
      // Vertical inner wheel-well backing disc so zero light/floor leaks behind spokes.
      b.gridPatch(12, 1, (i, j) => {
        const a = (-14 + 208 * i) * Math.PI / 180
        const rad = j === 0 ? 1.5 : r + 0.4
        return {
          p: [w.x + Math.cos(a) * rad, Math.max(w.y - 4.2, w.y + Math.sin(a) * rad), zIn],
          n: [0, 0, side],
        }
      }, { layer: TRIM_MATTE, part, flip: side < 0 })
    }
  }
  return { vertices: b.vertices, triangles: b.triangles }
}
