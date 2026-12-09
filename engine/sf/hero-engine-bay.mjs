// Reusable procedural 3D engine bay (HERO_PART_ID.ENGINE_BAY = 9) and wheel-house
// arch liners / undertray sealing for curve-sliced multi-part hero vehicles (#584).
// Parameterized by bay box and wheel wells so Cars #2-#11 share the exact same builder.
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { HERO_SUBROLES } from '../page/hero-limits.mjs'

const TRIM_MATTE = 2
const CHROME_METAL = 3
// Engine bay sub-roles read by hero-mesh.ts's ENGINE_BAY shading (0 stays deep undercoat black).
export const { BAY_COVER, BAY_CAP, BAY_FRAME, BAY_TANK } = HERO_SUBROLES.TRIM_MATTE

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
  const gridPatch = (nu, nv, fn, { layer, part, closedU = false, flip = false, sub: role = 0 }) => {
    const cols = closedU ? nu : nu + 1
    const base = vertices.length
    for (let j = 0; j <= nv; j++) {
      for (let i = 0; i < cols; i++) {
        const { p, n, uv } = fn(i / nu, j / nv)
        vertices.push({
          p: [Math.f16round(p[0]), Math.f16round(p[1]), Math.f16round(p[2])],
          n: norm(n),
          layer,
          part,
          sub: role,
          // Sub-role ranges must carry non-degenerate UVs (HMS1 packing): the patch's own, or an oblique planar
          // projection over the engine bay.
          ...(role && uv ? { uv } : role ? { uv: [
            clamp(((p[0] - 130) / 52) * 0.72 + ((p[2] - 15) / 64) * 0.26, 0, 1),
            clamp(((p[1] - 10) / 32) * 0.66 + ((p[2] - 15) / 64) * 0.22 + ((p[0] - 130) / 52) * 0.1, 0, 1),
          ] } : {}),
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
        const quad = flip ? [[a, c, b], [a, d, c]] : [[a, b, c], [a, c, d]]
        for (const ids of quad) {
          // Collapsed pole rows of the rounded boxes make zero-area slivers; skip them.
          const [p0, p1, p2] = ids.map((id) => vertices[id].p)
          if (Math.hypot(...cross(sub(p1, p0), sub(p2, p0))) < 1e-4) continue
          if (role) {
            // f16 slivers on the flat faces can still collapse in 16-bit UV; HMS1 rejects those for sub-roles.
            const [u0, u1, u2] = ids.map((id) => vertices[id].uv.map((x) => Math.round(x * 65535)))
            if ((u1[0] - u0[0]) * (u2[1] - u0[1]) === (u1[1] - u0[1]) * (u2[0] - u0[0])) continue
          }
          triangles.push({ ids, layer, part, sub: role })
        }
      }
    }
  }
  const sweep = (path, profile, { layer, part, up = [0, 1, 0], sub: role = 0 }) => {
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
    }, { layer, part, closedU: true, sub: role })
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

  const box = (lo, hi, layer, r = 0.6, role = 0) => {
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
    }, { layer, part, closedU: true, sub: role })
  }

  // Inline-6 block, sump, ribbed valve cover, 6 curved intake runners, and plenum.
  box([147, 17.5, -9.5], [167, 30, 6], TRIM_MATTE, 0.35)
  box([146.5, 15.5, -8], [168, 18, 5], TRIM_MATTE, 0.3)
  // B58-style satin graphite engine cover with twin raised ridges, oil filler and dipstick caps in yellow.
  box([148, 29.6, -8.2], [166.5, 33.4, 4.6], TRIM_MATTE, 0.3, BAY_COVER)
  for (const dz of [-5.4, 1.8]) box([149.5, 33.0, dz], [165, 34.2, dz + 1.2], TRIM_MATTE, 0.5, BAY_COVER)
  box([150.8, 33.4, -3.0], [153.8, 35.4, 0.0], TRIM_MATTE, 1, BAY_CAP)
  box([160.6, 33.2, 6.4], [161.6, 34.6, 7.4], TRIM_MATTE, 1, BAY_CAP)
  for (let k = 0; k < 6; k++) {
    const x = rx(149.6 + k * 2.9)
    const runner = spline2([[0, 0], [2.2, 2.6], [5.6, 2.8], [8.6, 0.8]], 1.4)
      .map(([u, v]) => [x, ry(30 + v), rz(5.6 + u)])
    b.sweep(runner, [[0.55 * sx, 0], [0, 0.55 * sy], [-0.55 * sx, 0], [0, -0.55 * sy]], { layer: CHROME_METAL, part, up: [1, 0, 0] })
  }
  box([147, 25, 13.6], [167, 31, 18.4], TRIM_MATTE, 0.4)
  // Turbo charge pipe from the hot side up and forward into the intercooler run.
  b.sweep(spline3([[rx(158), ry(23.5), rz(-10.5)], [rx(163), ry(26.5), rz(-14.5)], [rx(168), ry(30.5), rz(-16.5)], [rx(171), ry(31.5), rz(-18.5)]], 1.5),
    [[1.1 * sx, 0], [0, 1.1 * sy], [-1.1 * sx, 0], [0, -1.1 * sy]], { layer: CHROME_METAL, part, up: [0, 0, 1] })
  // Translucent coolant expansion tank and brake fluid reservoir, each with a yellow cap.
  box([167.6, 27.4, 12.6], [172.6, 33.2, 20.2], TRIM_MATTE, 0.35, BAY_TANK)
  box([168.8, 32.8, 14.8], [171.6, 35.0, 18.0], TRIM_MATTE, 1, BAY_CAP)
  box([140.2, 33.0, -14.2], [143.6, 36.4, -9.6], TRIM_MATTE, 0.35, BAY_TANK)
  box([141.0, 36.2, -12.8], [142.8, 37.4, -11.0], TRIM_MATTE, 1, BAY_CAP)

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
  // Twin cooling fan shroud rings sit behind the radiator core, where a fan belongs.
  for (const dz of [-9.6, 9.6]) {
    const zc = rz(dz)
    const yc = ry(24.9)
    b.gridPatch(10, 1, (i, j) => {
      const a = i * Math.PI * 2
      const rad = (5.6 - j * 1.1) * Math.min(sy, sz)
      return {
        p: [rx(172.2 + (1 - j) * 0.7), yc + Math.sin(a) * rad, zc + Math.cos(a) * rad],
        n: [0.85, Math.sin(a) * 0.5, Math.cos(a) * 0.5],
      }
    }, { layer: TRIM_MATTE, part, closedU: true })
  }
  // Battery, airbox, hoses, firewall, and inner fender aprons.
  box([139.4, 31, 15], [145.4, 38, 24], TRIM_MATTE, 0.3)
  box([167.5, 29, -24], [174, 36, -13], TRIM_MATTE, 0.45, BAY_COVER)
  b.sweep(spline3([[rx(173.5), ry(22), rz(-12)], [rx(170), ry(20), rz(-10)], [rx(167), ry(21), rz(-8.6)]], 1.4),
    [[0.8, 0], [0, 0.8], [-0.8, 0], [0, -0.8]], { layer: TRIM_MATTE, part, up: [0, 1, 0] })
  b.sweep(spline3([[rx(173.5), ry(31), rz(12)], [rx(170.5), ry(33), rz(9)], [rx(167.5), ry(31.5), rz(6.2)]], 1.4),
    [[0.8, 0], [0, 0.8], [-0.8, 0], [0, -0.8]], { layer: TRIM_MATTE, part, up: [0, 1, 0] })
  // Firewall bulkhead with a raked cowl lip, body-grey like the frame rails.
  b.gridPatch(4, 3, (i, j) => ({ p: [rx(138.6), ry(16 + 18 * j), rz(-25 + 50 * i)], n: [1, 0, 0] }), { layer: TRIM_MATTE, part, sub: BAY_FRAME })
  b.gridPatch(4, 1, (i, j) => ({ p: [rx(138.6 + 3.2 * j), ry(34 + 3.4 * j), rz(-25 + 50 * i)], n: [0.73, 0.68, 0] }), { layer: TRIM_MATTE, part, sub: BAY_FRAME })
  // Longitudinal frame rails along the bay floor, outboard of the engine.
  for (const side of [-1, 1]) box([140, 15.4, side * 23.6 - 1.6], [176.4, 19.6, side * 23.6 + 1.6], TRIM_MATTE, 0.2, BAY_FRAME)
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

/**
 * Symmetric chrome exhaust tips: an outer sleeve, a bright front lip and a dark bore, one per `tips` entry and its
 * mirror across `mid`. Built procedurally because reducing the source rings left one tip with 12% more chrome.
 * `x` is the lip's rearmost face (fine cells, rear at 0); the sleeve and bore run forward into the bumper by `depth`.
 */
export function buildHeroExhaustTips({ tips, x, depth = 1.6, mid, segments = 16, part = HERO_PART_ID.REAR_BUMPER, finish = 'chrome' }) {
  if (finish !== 'chrome' && finish !== 'dark') throw new Error(`unknown exhaust tip finish ${finish}`)
  const b = createBuilder()
  const chromeSub = finish === 'dark' ? HERO_SUBROLES.CHROME_METAL.DARK_CHROME : 0
  for (const { z, y, r, rIn } of tips) {
    for (const side of [-1, 1]) {
      const zc = mid + side * Math.abs(z - mid)
      const ring = (radius, xr) => (u) => {
        const a = u * Math.PI * 2
        return [xr, y + Math.sin(a) * radius, zc + Math.cos(a) * radius]
      }
      // A sub-role strip carries a small ring UV of its own (the bay's planar projection clamps flat back here).
      const strip = (inner, outer, normal, layer, role = 0) => b.gridPatch(segments, 1, (u, v) => {
        const p = v === 0 ? inner(u) : outer(u)
        const a = u * Math.PI * 2
        return { p, n: normal(a), uv: [0.002 + u * 0.03, 0.002 + v * 0.01] }
      }, { layer, part, closedU: true, sub: role })
      // Sleeve (outward-facing), lip (rear-facing), bore (inward-facing, dark).
      strip(ring(r, x + depth), ring(r, x), (a) => [0, Math.sin(a), Math.cos(a)], CHROME_METAL, chromeSub)
      strip(ring(r, x), ring(rIn, x), () => [-1, 0, 0], CHROME_METAL, chromeSub)
      strip(ring(rIn, x), ring(rIn, x + depth), (a) => [0, -Math.sin(a), -Math.cos(a)], TRIM_MATTE)
    }
  }
  return { vertices: b.vertices, triangles: b.triangles }
}

/** Concatenate procedural extras (each `{ vertices, triangles }` with local ids) into one. */
export function mergeHeroExtras(...extras) {
  const vertices = [], triangles = []
  for (const extra of extras) {
    if (!extra) continue
    const base = vertices.length
    vertices.push(...extra.vertices)
    for (const t of extra.triangles) triangles.push({ ...t, ids: t.ids.map((id) => id + base) })
  }
  return vertices.length ? { vertices, triangles } : null
}
