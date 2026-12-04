// Richter K3 (BMW G01 LCI X3 class) authored as Class-A multi-part panels (#584).
//
// Surfaces are fitted to the reviewed posed source, whose outer envelope gives
// the true proportions; every panel outline, shut line, opening, lens and
// trim strip below is authored here as smooth splines in fine cells of the
// [188, 70, 92] pose (x long with the nose at +x, y up, z across). The right
// half (z >= MID) is built and mirrored; centre pieces are built whole.
import {
  HERO_PART_ID as PART, LAYER, SUBROLE, add, axisFrame, chain, clamp, createMesh, cross, dot, emitPanel, fitHeightField, gridPatch, mul, norm,
  offsetLoop, resampleLoop, sampleSource, simplifyLoop, smoothstep, spline3, untangle, sampledAt, signedArea, spline, stadiumFrame, sub, surface, sweep,
} from '../hero-multipart.mjs'

export const MID = 46
const GAP = 0.06 // half the shut gap (fine cells of 2.5 cm -> ~3 mm real gap)
const ROLL = 0.09
const FLANGE = 0.45

/** Source faces of bolt-on parts are kept out of every body surface fit. */
function bodyFaceFilter(src) {
  const P = src.positions, I = src.indices
  return (f) => {
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 3; k++) { const i = I[f * 3 + k] * 3; x += P[i]; y += P[i + 1]; z += P[i + 2] }
    x /= 3; y /= 3; z /= 3
    const off = Math.abs(z - MID)
    if (x > 104 && x < 124 && y > 38.5 && y < 54 && off > 35.2) return false // mirrors
    if (x > 26 && x < 39 && y > 63.5 && off < 4) return false // shark fin
    return true
  }
}

const genericUv = (p) => [(p[0] + p[2] * 0.5) / 300, (p[1] + p[2] * 0.3) / 120]

/** Offset a loop inward, pinning only the mirror-plane coordinate where `pinMid` applies
 * so adjacent edges inset cleanly without V-notches on the centreline. */
function insetLoop(loop, d, pinMid = null) {
  const l = signedArea(loop) > 0 ? loop : loop.slice().reverse()
  const moved = offsetLoop(l, -d, true)
  return untangle(moved.map((p, i) => pinMid ? pinMid(l[i], p) : p))
}

/** Clip a polygon by the half plane a*u + b*v <= c (Sutherland-Hodgman). */
function clipHalf(poly, a, b, c) {
  const out = []
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length]
    const dp = a * p[0] + b * p[1] - c, dq = a * q[0] + b * q[1] - c
    if (dp <= 0) out.push(p)
    if ((dp <= 0) !== (dq <= 0)) {
      const t = dp / (dp - dq)
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t])
    }
  }
  return out
}

export function buildRichterK3(src, { wheels }) {
  const mesh = createMesh({ mid: MID })
  const keepBody = bodyFaceFilter(src)
  const labels = src.labels
  const P = src.positions, I = src.indices
  const centroidOf = (f) => {
    const c = [0, 0, 0]
    for (let k = 0; k < 3; k++) for (let a = 0; a < 3; a++) c[a] += P[I[f * 3 + k] * 3 + a] / 3
    return c
  }
  const rightHalf = (f) => P[I[f * 3] * 3 + 2] >= MID - 0.3 && P[I[f * 3 + 1] * 3 + 2] >= MID - 0.3 && P[I[f * 3 + 2] * 3 + 2] >= MID - 0.3
  // Orthographic envelopes lift authored view curves onto the body.
  const sideMap = sampleSource(src, axisFrame(0, 1, 2, 1, MID), [0, 188, 0, 70], 4, keepBody)
  const frontMap = sampleSource(src, axisFrame(2, 1, 0, 1, 0), [0, 92, 0, 70], 4, keepBody)
  const rearMap = sampleSource(src, axisFrame(2, 1, 0, -1, 0), [0, 92, 0, 70], 4, keepBody)
  const topMap = sampleSource(src, axisFrame(0, 2, 1, 1, 0), [0, 188, 0, 92], 4, keepBody)
  // Each view only lifts curves drawn on its own face of the car; a miss or a
  // hit on inner parts (wheel wells, underbody) falls back to that face.
  const sideZ = (x, y) => { const h = sampledAt(sideMap, x, y); return Math.max(MID + 30, MID + (Number.isFinite(h) ? h : 36)) }
  const frontX = (z, y) => { const h = sampledAt(frontMap, z, y); return Math.max(172, Number.isFinite(h) ? h : 184) }
  const rearX = (z, y) => { const h = sampledAt(rearMap, z, y); return Math.min(16, Number.isFinite(h) ? -h : 3) }
  const topY = (x, z) => { const h = sampledAt(topMap, x, z); return Number.isFinite(h) ? h : 40 }
  const to3 = ([kind, a, b, c]) => kind === 'S' ? [a, b, sideZ(a, b)] : kind === 'F' ? [frontX(a, b), b, a]
    : kind === 'R' ? [rearX(a, b), b, a] : kind === 'T' ? [a, topY(a, b), b] : [a, b, c]

  // ------------------------------------------------------------ surfaces
  const low = stadiumFrame({ front: 172, rear: 14, half: 30, radius: 22, mid: MID })
  const top = axisFrame(0, 2, 1, 1, 0)
  const rearFrame = axisFrame(2, 1, 0, -1, 0)
  const on = (frame) => (pt) => { const [u, v] = frame.inverse(Array.isArray(pt[0]) ? pt[0] : typeof pt[0] === 'string' ? to3(pt) : pt); return [u, v] }
  const L = on(low), T = on(top), R = on(rearFrame)
  const C = (frame, pts, opts = {}) => spline(pts.map(on(frame)), { step: 0.35, ...opts })

  const front = { x: wheels.front.x, y: wheels.front.y, r: 16.4 }
  const rear = { x: wheels.rear.x, y: wheels.rear.y, r: 16.2 }
  const inArch = (p, pad = 1.6) => p[2] > MID + 20 && [front, rear].some((w) => Math.hypot(p[0] - w.x, p[1] - w.y) < w.r + pad)

  // Knots symmetric about both mirror ends (s = 0 front, s = total rear) keep
  // the fitted skin exactly symmetric across the centre line.
  const lowStep = low.total / 40
  const lowDomain = [-2 * lowStep, low.total + 2 * lowStep, 2, 54]
  const lowSamples = sampleSource(src, low, [lowDomain[0], lowDomain[1], 2, 54], 2, (f) => keepBody(f) && rightHalf(f))
  const S_low = surface(low, fitHeightField(lowSamples, lowDomain, {
    nu: 47, nv: 15, lambda: 0.025, mirrorU: [0, low.total],
    // The rear face and the fascia carry recesses in the source; keep them stiffer.
    stiffness: (s) => 1 + 9 * smoothstep(160, 182, s) + 3 * (1 - smoothstep(14, 34, s)),
    weight: (s, y, h) => {
      if (h < -8 || h > 22) return 0
      const p = low.point(s, y, h)
      if (inArch(p)) return 0
      if (p[0] > 160 && y > 41) return 0
      if (y > 49.5) return 0
      // Grille, intakes and lamp pockets are authored openings: keep them from denting the skin.
      if (p[0] > 176 && p[2] < 80) {
        const z = p[2]
        // Kidneys, headlamp pockets, intakes and the lower grille are authored openings.
        if ((z < 63 && y > 26 && y < 36.2) || (z > 62 && y > 30 && y < 38.5) || (z > 63 && y > 12 && y < 26.5) || (z < 63.5 && y > 14 && y < 21.6)) return 0.03
      }
      if (p[0] < 10 && y < 21) return 0.3
      // The source carries pre-LCI lamp and plate recesses at the rear.
      if (p[0] < 16 && y > 32 && y < 44 && p[2] > 52) return 0.04
      if (p[0] < 8 && y > 26.5 && y < 41 && p[2] < 60) return 0.04
      return 1
    },
  }))
  const hoodSamples = sampleSource(src, top, [118, 190, 0, 92], 2, keepBody)
  const S_hood = surface(top, fitHeightField(hoodSamples, [120, 190, 8, 84], {
    nu: 15, nv: 17, lambda: 0.05, mirrorV: MID,
    weight: (x, z, y) => (y > 33 && Math.abs(z - MID) < 31 && x > 127 && x < 186 ? 1 : 0),
  }))
  const roofSamples = sampleSource(src, top, [8, 126, 0, 92], 2, keepBody)
  const S_roof = surface(top, fitHeightField(roofSamples, [8, 126, 14, 78], {
    nu: 24, nv: 12, lambda: 0.05, mirrorV: MID,
    weight: (x, z, y) => {
      const off = Math.abs(z - MID)
      if (y < 56 || off > 24 || x > 116 || x < 17) return 0
      if (off > 19.8 && off < 24 && x > 28 && x < 104) return 0.05
      return 1
    },
  }))
  const glassKeep = (lo, hi) => (f) => labels[f] === LAYER.GLASS && (() => { const c = centroidOf(f); return c[0] > lo && c[0] < hi })()
  const S_ws = surface(top, fitHeightField(sampleSource(src, top, [104, 142, 0, 92], 2, glassKeep(104, 142)), [104, 142, 10, 82], { nu: 10, nv: 14, lambda: 0.08, mirrorV: MID }))
  const S_rg = surface(rearFrame, fitHeightField(sampleSource(src, rearFrame, [0, 92, 40, 70], 2, glassKeep(0, 26)), [10, 82, 42, 66], { nu: 12, nv: 7, lambda: 0.08, mirrorU: MID }))
  const greenSamples = sampleSource(src, low, [40, 190, 40, 70], 2, (f) => keepBody(f) && rightHalf(f) && centroidOf(f)[2] > MID + 22)
  const S_green = surface(low, fitHeightField(greenSamples, [44, 186, 42, 68], {
    nu: 30, nv: 9, lambda: 0.04, weight: (s, y, h) => (h < -14 || h > 6 ? 0 : 1),
  }))

  const first = mesh.triangles.length
  const emit = (surf, outline, holes, opts) => {
    const r = emitPanel(mesh, surf, outline, holes, { ...opts, local: opts.local ?? ((u, v, p) => genericUv(p)) })
    ;(mesh.stats ??= []).push({ name: opts.name ?? `${opts.layer}/${opts.part}`, triangles: r.triangles, outline, holes, tri: r.tri })
    return r
  }
  const pinMid = (frame) => frame === low
    ? (orig, moved) => Math.abs(orig[0]) < 0.05 ? [0, moved[1]] : Math.abs(orig[0] - low.total) < 0.05 ? [low.total, moved[1]] : moved
    : frame === top
      ? (orig, moved) => Math.abs(orig[1] - MID) < 0.05 ? [moved[0], MID] : moved
      : (orig, moved) => Math.abs(orig[0] - MID) < 0.05 ? [MID, moved[1]] : moved
  const onMid = (frame) => frame === low ? (p) => Math.abs(p[0]) < 0.05 || Math.abs(p[0] - low.total) < 0.05 : frame === top ? (p) => Math.abs(p[1] - MID) < 0.05 : (p) => Math.abs(p[0] - MID) < 0.05
  const midFlange = (p) => Math.abs(p[2] - MID) < 0.08
  const body = (surf, loop, holes, opts) => {
    const frame = surf.frame
    const d = opts.inset ?? (GAP + ROLL)
    const outline = insetLoop(loop, d, pinMid(frame))
    const hs = holes.map((h) => insetLoop(h, -d))
    return emit(surf, outline, hs, { roll: ROLL, depth: FLANGE, noFlange: midFlange, edge: 1.6, inner: 3.7, maxEdge: 6, ...opts })
  }

  // Exact symmetric evaluation of S_low across z = MID (matches mesh.mirror identically).
  const S_low_sym = (q) => {
    const mirrored = q[2] < MID
    const qr = mirrored ? [q[0], q[1], 2 * MID - q[2]] : q
    const [s, y] = low.inverse(qr)
    const p = S_low.point(s, y), n = S_low.normal(s, y)
    return mirrored ? { p: [p[0], p[1], 2 * MID - p[2]], n: [n[0], n[1], -n[2]] } : { p, n }
  }

  // Straight-segmented polygon loop in frame coordinates (avoids closed-spline oval bulging on pillars).
  const polyLoop = (frame, pts, step = 1.6) => {
    const mapped = pts.map(on(frame))
    const out = []
    for (let i = 0; i < mapped.length; i++) {
      const a = mapped[i], b = mapped[(i + 1) % mapped.length]
      const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step))
      for (let k = 0; k < n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n])
    }
    return out
  }

  // Reveal strip sweeping along a 3D curve from outer offset to inner offset along `dirs`,
  // with true perpendicular normals (never parallel to the strip) and consistent winding.
  const revealStrip = (pts, dirs, d0, d1, opts) => {
    const closed = !!opts.closedU
    const n = pts.length
    const m = closed ? n : n - 1
    const ring0 = pts.map((p, i) => add(p, dirs[i], d0))
    const ring1 = pts.map((p, i) => add(p, dirs[i], d1))
    // Compute per-vertex normal perpendicular to both curve tangent and sweep direction.
    const normals = pts.map((_, i) => {
      const prev = closed ? (i - 1 + n) % n : Math.max(0, i - 1)
      const next = closed ? (i + 1) % n : Math.min(n - 1, i + 1)
      const t = sub(ring0[next], ring0[prev])
      const s = sub(ring1[i], ring0[i])
      const vn = norm(cross(t, s))
      return opts.flipNormal ? mul(vn, -1) : vn
    })
    gridPatch(mesh, m, 1, (u, v) => {
      const idx = Math.round(u * m) % n
      return { p: v < 0.5 ? ring0[idx] : ring1[idx], n: normals[idx] }
    }, { ...opts, orient: false, flip: !!opts.flipNormal })
  }

  // ------------------------------------------------------------ design lines
  const belt = 45.8, rocker = 14.6, bottom = 7.4
  const archPts = (w, r, a0, a1, n = 36) => Array.from({ length: n + 1 }, (_, i) => {
    const a = (a0 + (a1 - a0) * i / n) * Math.PI / 180
    return L(['X', w.x + Math.cos(a) * r, w.y + Math.sin(a) * r, MID + 36])
  })
  // Headlamp: authored directly in strictly monotonic stadium (s, y) coordinates so
  // the top and bottom brow lines sweep cleanly round the corner with zero kink/V-notch.
  const lampTopSY = [[13.5, 34.4], [16.8, 35.8], [20.5, 36.8], [24.2, 37.3], [27.8, 37.2], [30.8, 36.6], [32.4, 35.9]]
  const lampBotSY = [[32.4, 35.9], [31.2, 34.7], [28.4, 33.2], [25.0, 31.8], [21.2, 31.2], [17.4, 31.7], [14.8, 32.8], [13.5, 34.4]]
  const lampTop = spline(lampTopSY, { step: 0.35 })
  const lampBottom = spline(lampBotSY, { step: 0.35 })
  const lampLoop = chain(lampTop, lampBottom)
  // Exact S_hood <-> S_low intersection along the fender shut line (x = 171..131) and nose (z = 46..62).
  const hoodSide3 = []
  for (let i = 0; i < 12; i++) {
    const x = 170.5 - i * 3.6
    let z = 74.8
    for (let it = 0; it < 6; it++) {
      const y = S_hood.height(x, z)
      const [s] = low.inverse([x, y, z])
      z = S_low.point(s, y)[2]
    }
    hoodSide3.push([x, S_hood.height(x, z), z])
  }
  const hoodSide = hoodSide3.map((p) => ['X', ...p])
  const noseMeet3 = []
  for (let z = 46; z <= 61.5; z += 2.6) {
    let x = 181.5
    for (let it = 0; it < 6; it++) {
      const y = S_hood.height(x, z)
      const [s] = low.inverse([x, y, z])
      x = S_low.point(s, y)[0]
    }
    noseMeet3.push([x, S_hood.height(x, z), z])
  }
  const lampInner3 = S_low.point(lampTopSY[0][0], lampTopSY[0][1])
  const bumperTop = [...noseMeet3.map((p) => ['X', ...p]), ['X', lampInner3[0], lampInner3[1] + 0.6, lampInner3[2]]]
  // LCI rear lamp: slim two-bar wedge running inboard onto the tailgate and a
  // tall rounded outer block wrapping the corner. Authored as (outward, up).
  const lci = [
    [0.0, 0.47], [0.10, 0.575], [0.33, 0.665], [0.55, 0.735], [0.65, 0.84], [0.74, 0.975], [0.87, 0.995], [0.96, 0.9], [1.0, 0.64],
    [1.0, 0.36], [0.965, 0.11], [0.87, 0.01], [0.74, 0.0], [0.63, 0.11], [0.555, 0.265], [0.33, 0.285], [0.11, 0.33],
  ]
  const lciInner = 56.4, lciSpan = 25.2, lciBase = 34.4, lciHeight = 8.6, lciSplit = 0.555
  const lciTo3 = ([o, v]) => {
    const z = lciInner + o * lciSpan, y = lciBase + v * lciHeight
    if (z <= 79) return to3(['R', z, y])
    // Past the corner the lens continues forward along the side.
    const x = rearX(79, y) + (z - 79) * 1.35
    return [x, y, sideZ(x, y)]
  }
  const lciDense = spline(lci, { closed: true, step: 0.012 })
  const lciPiece = (inner) => {
    const clipped = inner ? clipHalf(lciDense, 1, 0, lciSplit - GAP / lciSpan) : clipHalf(lciDense, -1, 0, -(lciSplit + GAP / lciSpan))
    return clipped.map((ov) => ({ ov, sy: L(lciTo3(ov)) }))
  }
  const lciInnerPiece = lciPiece(true), lciOuterPiece = lciPiece(false)
  // Lens contour without its seam segment, from one seam end to the other.
  const lensPath = (piece, startTop) => {
    const n = piece.length
    const onSeam = (i) => Math.abs(piece[i].ov[0] - (piece === lciInnerPiece ? lciSplit - GAP / lciSpan : lciSplit + GAP / lciSpan)) < 1e-6
    const ends = []
    for (let i = 0; i < n; i++) if (onSeam(i)) ends.push(i)
    const top = ends.reduce((b, i) => piece[i].ov[1] > piece[b].ov[1] ? i : b, ends[0])
    const bottom = ends.reduce((b, i) => piece[i].ov[1] < piece[b].ov[1] ? i : b, ends[0])
    const walk = (from, to, step) => { const out = []; for (let i = from; ; i = (i + step + n) % n) { out.push(piece[i].sy); if (i === to || out.length > n) break } return out }
    // The two seam ends are neighbours in the clipped polygon; walk the other way round.
    const from = startTop ? top : bottom, to = startTop ? bottom : top
    return walk(from, to, (from + 1) % n === to ? -1 : 1)
  }
  const seamZ = lciInner + lciSplit * lciSpan
  const lciAt = (v) => {
    // Where the tailgate seam meets the lens top (v high) or bottom (v low).
    let best = null
    for (let i = 0; i < lciDense.length; i++) {
      const a = lciDense[i], b = lciDense[(i + 1) % lciDense.length]
      if ((a[0] - lciSplit) * (b[0] - lciSplit) > 0) continue
      const t = (lciSplit - a[0]) / (b[0] - a[0] || 1e-9), y = a[1] + (b[1] - a[1]) * t
      if (!best || (v > 0.5 ? y > best : y < best)) best = y
    }
    return lciBase + best * lciHeight
  }
  const seamTop = lciAt(1), seamBottom = lciAt(0)

  const seamFrontDoor = [['S', 130.0, belt - 0.2], ['S', 131.4, 38], ['S', 132.3, 28], ['S', 132.3, rocker]]
  const seamDoors = [['S', 86.9, belt], ['S', 87.2, 30], ['S', 87.6, rocker]]
  const seamRearDoor = [['S', 49.6, belt + 0.25], ['S', 49.9, 40], ['S', 51.5, 35], ['S', 54.6, 30.5], ['S', 58.9, 26.2], ['S', 61.7, 21], ['S', 62.4, rocker]]
  const bumperSeamFront = [['X', ...S_low.point(lampBotSY[1][0], lampBotSY[1][1])], ['S', 165.4, 31], ['S', 165.6, 27], ['X', front.x + Math.cos(0.5) * front.r, front.y + Math.sin(0.5) * front.r, MID + 36]]
  const rearBumperLine = [['X', rear.x + Math.cos(2.46) * rear.r, rear.y + Math.sin(2.46) * rear.r, MID + 36], ['S', 20, 26.1], ['S', 12, 26.8], ['R', 80, 27.2], ['R', 72, 27.4], ['R', 62.2, 27.4]]
  const tailgateSide = [['R', 62.2, 27.4], ['R', 65.8, 28.2], ['R', 69.0, 30.8], ['R', seamZ - 0.1, seamBottom - 0.4]]
  const diffuserLine = [['R', 46, 19.6], ['R', 62, 19.7], ['R', 74, 20.3], ['R', 80, 21.6], ['S', 14, 22.8], ['S', 24, 23.6], ['X', rear.x + Math.cos(2.55) * rear.r, rear.y + Math.sin(2.55) * rear.r, MID + 36]]

  // ------------------------------------------------------------ front bumper
  {
    const kidney = C(low, [['F', 47.6, 26.4], ['F', 54.8, 26.1], ['F', 61.0, 26.8], ['F', 62.2, 29.8], ['F', 61.8, 34.4], ['F', 59.8, 35.8], ['F', 54.0, 36.0], ['F', 48.2, 35.9], ['F', 47.0, 34.6], ['F', 47.0, 28.0]], { closed: true })
    const intake = C(low, [['F', 64.8, 22.2], ['F', 66.8, 25.4], ['F', 72, 25.9], ['F', 76.6, 25.4], ['F', 78.6, 23.4], ['F', 78.9, 17], ['F', 77.5, 14.1], ['F', 71, 13.5], ['F', 67.8, 13.8], ['F', 66.3, 17.5]], { closed: true })
    const grille = [['F', 46, 21.2], ['F', 60.4, 21.2], ['F', 62.6, 20.2], ['F', 62.8, 16.4], ['F', 60.6, 14.8], ['F', 46, 14.8]]
    const lip = [['F', 46, 13.8], ['F', 60.8, 13.8], ['F', 63.2, 12.4], ['F', 62.2, 10.0], ['F', 58, 9.0], ['F', 46, 9.0]]
    // Bumper outline follows the monotonic lamp lower edge, fender seam and arch.
    const lampUnder = spline([[lampTopSY[0][0], lampTopSY[0][1] + 0.9], ...lampBotSY.slice(1).reverse()], { step: 0.35 })
    const outline = chain(
      C(low, [['F', 46, 13.8], ['F', 46, 21.2]]).slice(0, 1),
      C(low, grille.slice().reverse()),
      C(low, [['F', 46, 21.2], ['X', ...noseMeet3[0]]]),
      C(low, bumperTop),
      lampUnder,
      C(low, bumperSeamFront),
      archPts(front, front.r, 28.6, 0, 10),
      C(low, [['X', front.x + front.r, front.y - 1.5, MID + 36], ['S', 167.4, 9.8], ['S', 170.5, bottom + 0.5], ['F', 80.5, bottom + 0.3], ['F', 70, bottom], ['F', 63.6, bottom + 0.6], ['F', 63.2, 12.4]]),
      C(low, [['F', 63.2, 12.4], ['F', 60.8, 13.8], ['F', 46, 13.8]]),
    )
    body(S_low, outline, [kidney, intake], { name: 'bumperF', layer: LAYER.BODY_PAINT, part: PART.FRONT_BUMPER })
    // Openings: dark backing kept within voxel support reach (zero voxel bleed), chrome kidney bezels, vertical slats, aero blades.
    const back = (loop, depth, layer, part, opts = {}) => emit(S_low, loop, [], { layer, part, offset: -depth, edge: 0.8, inner: 2, ...opts })
    back(insetLoop(kidney, -0.2), 0.85, LAYER.TRIM_MATTE, PART.FRONT_BUMPER)
    back(insetLoop(intake, -0.2), 0.85, LAYER.TRIM_MATTE, PART.FRONT_BUMPER, { subrole: SUBROLE.GRILLE_INTAKE, chart: mesh.chart('intake', LAYER.TRIM_MATTE, SUBROLE.GRILLE_INTAKE), local: (u, v) => [clamp((u - 2) / 30, 0.02, 0.98), clamp((v - 13) / 13, 0.02, 0.98)] })
    emit(S_low, insetLoop(chain(C(low, grille)), 0.05, pinMid(low)), [], { layer: LAYER.TRIM_MATTE, part: PART.FRONT_BUMPER, offset: -0.65, edge: 0.8, inner: 2 })
    emit(S_low, insetLoop(chain(C(low, lip)), 0.05, pinMid(low)), [], { layer: LAYER.CHROME_METAL, part: PART.FRONT_BUMPER, offset: 0.16, edge: 0.8, inner: 2, roll: 0.15, depth: 0.45, noFlange: midFlange })
    // Kidney bezel: smooth chrome tube standing proud of the fascia.
    const bezel = insetLoop(kidney, -0.28).map(([s, y]) => add(S_low.point(s, y), S_low.normal(s, y), 0.24))
    const step = Math.max(1, Math.round(bezel.length / 48))
    sweep(mesh, bezel.filter((_, i) => i % step === 0), [[0.42, 0], [0, 0.36], [-0.42, 0], [0, -0.36]], { layer: LAYER.CHROME_METAL, part: PART.FRONT_BUMPER, closedPath: true, up: [1, 0, 0] })
    // Vertical kidney slats (7 crisp vertical chrome ribs per kidney).
    for (let z = 48.6; z < 60.8; z += 1.9) {
      const s0 = L(['F', z, 26.9]), s1 = L(['F', z, 35.3])
      const path = [0, 1, 2, 3].map((k) => {
        const s = s0[0] + (s1[0] - s0[0]) * k / 3, y = s0[1] + (s1[1] - s0[1]) * k / 3
        return add(S_low.point(s, y), S_low.normal(s, y), -0.38)
      })
      sweep(mesh, path, [[0.11, -0.45], [0.11, 0.32], [-0.11, 0.32], [-0.11, -0.45]].map(([a, b]) => [b, a]), { layer: LAYER.CHROME_METAL, part: PART.FRONT_BUMPER, up: [1, 0, 0] })
    }
    // Intake aero blades.
    for (const y of [17.4, 20.8]) {
      const path = [66.6, 70, 74, 78.0].map((z) => { const [s, yy] = L(['F', z, y + (z - 66) * 0.10]); return add(S_low.point(s, yy), S_low.normal(s, yy), -0.45) })
      sweep(mesh, path, [[0.38, 0.14], [0.38, -0.14], [-0.55, -0.14], [-0.55, 0.14]], { layer: LAYER.TRIM_MATTE, part: PART.FRONT_BUMPER, up: [0, 1, 0] })
    }
    // Slim vertical US-spec amber side reflector forward of the wheel arch.
    const refl = polyLoop(low, [['S', 169.4, 15.0], ['S', 170.5, 14.9], ['S', 170.6, 18.6], ['S', 169.5, 18.7]], 0.5)
    emit(S_low, refl, [], { layer: LAYER.LAMP, part: PART.FRONT_BUMPER, offset: 0.08, edge: 0.4, inner: 1 })
  }

  // ------------------------------------------------------------ headlamp
  {
    const lens = insetLoop(lampLoop, 0.04)
    const ss = lens.map((p) => p[0]), ys = lens.map((p) => p[1])
    const [s0, s1, y0, y1] = [Math.min(...ss), Math.max(...ss), Math.min(...ys), Math.max(...ys)]
    const chart = mesh.chart('lampFR', LAYER.LAMP, SUBROLE.LAMP_FR)
    emit(S_low, lens, [], {
      layer: LAYER.LAMP, subrole: SUBROLE.LAMP_FR, part: PART.LAMPS_FRONT, chart, offset: 0.06, edge: 0.6, inner: 1.6,
      local: (s, y) => [clamp((s - s0) / (s1 - s0), 0, 1), clamp((y - y0) / (y1 - y0), 0, 1)],
    })
    // Tight dark housing bezel around the lens.
    emit(S_low, insetLoop(lampLoop, -0.35), [insetLoop(lampLoop, 0.0)], { layer: LAYER.TRIM_MATTE, part: PART.LAMPS_FRONT, offset: -0.22, edge: 0.45, inner: 1 })
  }

  // ------------------------------------------------------------ fender
  {
    const hoodStartSY = L(hoodSide[0])
    const lampTopRear = spline([hoodStartSY, ...lampTopSY.filter(([s]) => s > hoodStartSY[0] + 0.5), lampBotSY[1]], { step: 0.35 })
    const outline = chain(
      lampTopRear,
      C(low, bumperSeamFront),
      archPts(front, front.r, 28.6, 180, 40),
      C(low, [['X', front.x - front.r, rocker, MID + 36], ['S', 132.3, rocker]]),
      C(low, seamFrontDoor.slice().reverse()),
      C(low, hoodSide.slice().reverse()),
    )
    body(S_low, outline, [], { name: 'fender', layer: LAYER.BODY_PAINT, part: PART.BODY })
  }

  // ------------------------------------------------------------ doors
  const doorPanels = []
  {
    const fd = chain(C(low, seamFrontDoor), C(low, [['S', 132.3, rocker], ['S', 87.6, rocker]]), C(low, seamDoors.slice().reverse()), C(low, [['S', 86.9, belt], ['S', 110, belt], ['S', 130.0, belt - 0.2]]))
    doorPanels.push(body(S_low, fd, [], { name: 'doorF', layer: LAYER.BODY_PAINT, part: PART.DOOR_FR }))
    const rd = chain(C(low, seamDoors), C(low, [['S', 87.6, rocker], ['S', 62.4, rocker]]), C(low, seamRearDoor.slice().reverse()), C(low, [['S', 49.6, belt + 0.25], ['S', 70, belt], ['S', 86.9, belt]]))
    doorPanels.push(body(S_low, rd, [], { name: 'doorR', layer: LAYER.BODY_PAINT, part: PART.DOOR_RR }))
    // Rocker cladding under each door and a brushed garnish strip.
    for (const [x0, x1, part] of [[132.3, front.x - front.r, PART.BODY], [87.6, 132.3, PART.DOOR_FR], [62.4, 87.6, PART.DOOR_RR], [rear.x + rear.r, 62.4, PART.BODY]]) {
      const loop = chain(C(low, [['S', x1, rocker], ['S', x0, rocker]]), C(low, [['S', x0, 8.6], ['S', x1, 8.6]]))
      body(S_low, loop, [], { layer: LAYER.TRIM_MATTE, part, roll: 0.15, depth: 0.4 })
      if (part !== PART.BODY) {
        const path = [x1 - 0.6, (x0 + x1) / 2, x0 + 0.6].map((x) => { const [s, y] = L(['S', x, 12.4]); return add(S_low.point(s, y), S_low.normal(s, y), 0.18) })
        sweep(mesh, spline(path.map((p) => [p[0], p[2]]), { step: 3 }).map(([x, z]) => [x, 12.4, z]), [[0.6, 0.12], [-0.6, 0.12], [-0.6, -0.12], [0.6, -0.12]].map(([a, b]) => [a, b]), { layer: LAYER.CHROME_METAL, part, up: [0, 1, 0] })
      }
    }
    // Sculpted door pull handles (clean proud painted bar over subtle recessed shadow pocket).
    for (const [x0, x1, part] of [[89.6, 99.0, PART.DOOR_FR], [50.8, 59.4, PART.DOOR_RR]]) {
      const path = [x0, (x0 + x1) / 2, x1].map((x) => { const [s, y] = L(['S', x, 41.5]); return add(S_low.point(s, y), S_low.normal(s, y), 0.36) })
      sweep(mesh, spline3(path, 1.5), [[0.42, 0.22], [-0.42, 0.22], [-0.36, -0.22], [0.36, -0.22]], { layer: LAYER.BODY_PAINT, part, up: [0, 1, 0] })
      const recess = C(low, [['S', x0 + 0.6, 40.9], ['S', x1 - 0.6, 40.9], ['S', x1 - 0.6, 42.1], ['S', x0 + 0.6, 42.1]], { closed: true })
      emit(S_low, recess, [], { layer: LAYER.TRIM_MATTE, part, offset: 0.04, edge: 0.8, inner: 2 })
    }
  }

  // ------------------------------------------------------------ rear quarter, tailgate, rear bumper, LCI lamps
  {
    // Lens charts: outward o in [0,1] runs inboard -> outboard; RR draws outward = 1 - u.
    const chart = mesh.chart('lampRR', LAYER.LAMP, SUBROLE.LAMP_RR)
    for (const [piece, part] of [[lciInnerPiece, PART.TAILGATE], [lciOuterPiece, PART.LAMPS_REAR]]) {
      const loop = piece.map((p) => p.sy)
      // Local UV from the authored (o, v): interpolate by nearest boundary sample of the dense lens.
      const lookup = (s, y) => {
        let best = 0, bd = Infinity
        for (let i = 0; i < piece.length; i++) { const d = (piece[i].sy[0] - s) ** 2 + (piece[i].sy[1] - y) ** 2; if (d < bd) { bd = d; best = i } }
        return piece[best].ov
      }
      // Interior points: invert the (o, v) -> (s, y) map with two Newton steps from the nearest boundary sample.
      const local = (s, y) => {
        let [o, v] = lookup(s, y)
        for (let it = 0; it < 4; it++) {
          const e = 0.01
          const p0 = L(lciTo3([o, v])), pu = L(lciTo3([o + e, v])), pv = L(lciTo3([o, v + e]))
          const j = [[(pu[0] - p0[0]) / e, (pv[0] - p0[0]) / e], [(pu[1] - p0[1]) / e, (pv[1] - p0[1]) / e]]
          const det = j[0][0] * j[1][1] - j[0][1] * j[1][0]
          if (Math.abs(det) < 1e-9) break
          const r = [s - p0[0], y - p0[1]]
          o += (j[1][1] * r[0] - j[0][1] * r[1]) / det
          v += (-j[1][0] * r[0] + j[0][0] * r[1]) / det
        }
        return [clamp(1 - o, 0, 1), clamp(v, 0, 1)]
      }
      emit(S_low, loop, [], { layer: LAYER.LAMP, subrole: SUBROLE.LAMP_RR, part, chart, offset: part === PART.TAILGATE ? 0.32 : 0.14, edge: 0.6, inner: 1.7, local, roll: 0, depth: 0.45, flangeLayer: LAYER.TRIM_MATTE })
    }
    // Tailgate: glass bottom, seam down to the lamp, round the inner lens, seam to the bumper, plate pocket notch.
    const pocket = [['R', 58.4, 27.4], ['R', 58.6, 33.2], ['R', 57.8, 34.8], ['R', 55.6, 35.3], ['R', 46, 35.3]]
    const tailgate = chain(
      C(low, [['R', 46, 35.3], ['R', 46, 48.5]]),
      C(low, [['R', 46, 48.5], ['R', 58, 48.4], ['R', 66, 48.5], ['R', 69.6, 49.2], ['R', seamZ, 48.0], ['R', seamZ, seamTop + 0.3]]),
      lensPath(lciInnerPiece, true),
      C(low, [['R', seamZ, seamBottom - 0.3], ...tailgateSide.slice().reverse()]),
      C(low, [['R', 62.2, 27.4], ['R', 58.4, 27.4]]),
      C(low, pocket),
    )
    body(S_low, tailgate, [], { name: 'tailgate', layer: LAYER.BODY_PAINT, part: PART.TAILGATE, offset: 0.25, flangeLayer: LAYER.BODY_PAINT })
    emit(S_low, insetLoop(chain(C(low, [['R', 46, 27.5], ['R', 58.3, 27.5], ['R', 58.5, 33.1], ['R', 57.7, 34.7], ['R', 55.6, 35.2], ['R', 46, 35.2]], { closed: true })), 0.05, pinMid(low)), [],
      { layer: LAYER.BODY_PAINT, part: PART.TAILGATE, offset: -0.42, edge: 0.6, inner: 2 })
    // Quarter: rear door seam, arch, bumper line, round the outer lens, seam up, beltline forward.
    const quarter = chain(
      C(low, seamRearDoor),
      C(low, [['S', 62.4, rocker], ['X', rear.x + rear.r, rocker, MID + 36]]),
      archPts(rear, rear.r, 0, 141.0, 30),
      C(low, rearBumperLine),
      C(low, tailgateSide),
      lensPath(lciOuterPiece, false),
      C(low, [['R', seamZ + 0.25, seamTop + 0.3], ['R', seamZ + 0.25, 48.0], ['R', 72, 48.6], ['S', 12, 48.7], ['S', 22, 48.9], ['S', 29.6, 49.2], ['S', 34, 48.2], ['S', 42, 47.0], ['S', 49.6, belt + 0.25]]),
    )
    body(S_low, quarter, [], { name: 'quarter', layer: LAYER.BODY_PAINT, part: PART.BODY })
    // Rear bumper: painted upper and matte diffuser with exhaust cut-outs and a satin valance.
    const upper = chain(
      C(low, rearBumperLine.slice().reverse()),
      archPts(rear, rear.r, 141.0, 146.1, 3),
      C(low, diffuserLine.slice().reverse()),
      C(low, [['R', 46, 19.6], ['R', 46, 27.4]]),
      C(low, [['R', 46, 27.4], ['R', 58.4, 27.4], ['R', 62.2, 27.4]]),
    )
    body(S_low, upper, [], { name: 'bumperR', layer: LAYER.BODY_PAINT, part: PART.REAR_BUMPER })
    const exhaust = { z: 64.0, y: 15.0, r: 2.15 }
    const tipHole = Array.from({ length: 28 }, (_, i) => { const a = i / 28 * Math.PI * 2; return L(['R', exhaust.z + Math.cos(a) * (exhaust.r + 0.72), exhaust.y + Math.sin(a) * (exhaust.r + 0.72)]) })
    const valance = [['R', 46, 9.6], ['R', 57.5, 9.6], ['R', 60.0, 10.6], ['R', 59.6, 12.6], ['R', 57.5, 13.4], ['R', 46, 13.4]]
    const diffuser = chain(
      C(low, diffuserLine),
      archPts(rear, rear.r, 146.1, 180, 8),
      C(low, [['X', rear.x - rear.r, 10, MID + 36], ['S', 20, 9.4], ['S', 10, 9.2], ['R', 78, 9.2], ['R', 62, 9.2], ['R', 60.0, 10.6]]),
      C(low, valance.slice(2)),
      C(low, [['R', 46, 13.4], ['R', 46, 19.6]]),
    )
    body(S_low, diffuser, [tipHole], { name: 'diffuser', layer: LAYER.TRIM_MATTE, part: PART.REAR_BUMPER, roll: 0.12, depth: 0.45 })
    emit(S_low, insetLoop(chain(C(low, valance, { closed: true })), 0.08, pinMid(low)), [], { layer: LAYER.CHROME_METAL, part: PART.REAR_BUMPER, offset: 0.18, edge: 0.6, inner: 2, roll: 0.15, depth: 0.45, noFlange: midFlange })
    // Twin hollow round tips tucked cleanly into the diffuser cutouts.
    const axis = [1, 0, 0]
    const [exS, exY] = L(['R', exhaust.z, exhaust.y])
    const centre = S_low.point(exS, exY)
    const tipFront = add(centre, axis, -0.45), tipBack = add(centre, axis, 3.0)
    const ringProfile = (r) => Array.from({ length: 20 }, (_, i) => { const a = i / 20 * Math.PI * 2; return [Math.cos(a) * r, Math.sin(a) * r] })
    sweep(mesh, [tipFront, tipBack], ringProfile(exhaust.r), { layer: LAYER.CHROME_METAL, part: PART.REAR_BUMPER, up: [0, 1, 0], capEnds: false })
    sweep(mesh, [tipBack, add(tipFront, axis, 0.0)], ringProfile(exhaust.r - 0.35), { layer: LAYER.TRIM_MATTE, part: PART.REAR_BUMPER, up: [0, 1, 0], capEnds: false })
    gridPatch(mesh, 20, 1, (i, j) => {
      const a = i * Math.PI * 2, r = exhaust.r - 0.35 * j
      return { p: add(tipFront, [0, Math.sin(a) * r, Math.cos(a) * r]), n: [-1, 0, 0] }
    }, { layer: LAYER.CHROME_METAL, part: PART.REAR_BUMPER, closedU: true, flip: true })
    gridPatch(mesh, 20, 1, (i, j) => {
      const a = i * Math.PI * 2, r = (exhaust.r - 0.35) * (1 - j)
      return { p: add(tipBack, [-0.5, Math.sin(a) * r, Math.cos(a) * r]), n: [-1, 0, 0] }
    }, { layer: LAYER.TRIM_MATTE, part: PART.REAR_BUMPER, closedU: true, flip: true })
    // Slim red rear reflectors low on the bumper corners.
    const refl = polyLoop(low, [['R', 69, 21.5], ['R', 77.5, 22.0], ['S', 7.2, 22.5], ['S', 7.4, 23.4], ['R', 77.5, 22.9], ['R', 69, 22.4]], 1.0)
    emit(S_low, refl, [], { layer: LAYER.LAMP, part: PART.REAR_BUMPER, offset: 0.1, edge: 0.4, inner: 1 })
  }

  // ------------------------------------------------------------ underbody
  // Tapered floor tray stays cleanly inside the front/rear bumper overhangs.
  gridPatch(mesh, 24, 3, (i, j) => {
    const x = 14 + i * 156
    const taper = x < 28 ? 0.55 + 0.45 * (x - 14) / 14 : x > 156 ? 0.55 + 0.45 * (170 - x) / 14 : 1
    return { p: [x, 9.2, MID + j * 31 * taper], n: [0, -1, 0] }
  }, { layer: LAYER.TRIM_MATTE, part: PART.BODY })

  // ------------------------------------------------------------ greenhouse
  const dloTop = [['S', 29.6, 49.6], ['S', 31.2, 51.4], ['S', 35, 56.0], ['S', 41, 59.3], ['S', 50, 60.8], ['S', 65, 61.35], ['S', 85, 61.45], ['S', 100, 60.8], ['S', 108, 59.3], ['S', 114, 56.6], ['S', 120, 52.4], ['S', 125, 48.6], ['S', 127.4, 46.2]]
  const dloTopCurve = C(low, dloTop)
  const dloBottom = [['S', 127.4, 46.2], ['S', 110, belt + 0.05], ['S', 70, belt + 0.1], ['S', 49.6, belt + 0.35], ['S', 42, 47.0], ['S', 34, 48.2], ['S', 29.6, 49.6]]
  const glassLoops = []
  let frameLoop = null
  {
    // Body-colour frame: A-pillar, roof side and D-pillar, from the beltline to the roof edge.
    const wsEdge = [[134.2, 72.6], [131.5, 73.4], [126, 73.6], [120, 73.0], [115.6, 71.4], [113.4, 69.0]].map(([x, z]) => [x, S_ws.height(x, z) + 0.2, z + 0.9])
    const roofEdge = Array.from({ length: 12 }, (_, i) => { const x = 112 - i * 8.2; return [x, S_roof.height(x, 69.2) - 0.3, 69.2 + 0.6] })
    const rgEdge = [[70.6, 61.0], [71.6, 57], [72.2, 52.5], [72.3, 49.6]].map(([z, y]) => [-S_rg.height(z, y) + 0.4, y, z + 0.6])
    const framePieces = [
      C(low, [['S', 129.6, belt - 0.15], ...wsEdge.map((p) => ['X', ...p])]),
      C(low, roofEdge.map((p) => ['X', ...p])),
      C(low, [['X', 18.5, S_roof.height(18.5, 68) - 1.5, 70.4], ...rgEdge.map((p) => ['X', ...p]), ['R', seamZ + 0.3, 48.0]]),
      C(low, [['R', seamZ + 0.3, 48.0], ['R', 72, 48.6], ['S', 12, 48.7], ['S', 22, 48.9], ['S', 29.6, 49.25]]),
    ]
    const frame = chain(...framePieces, dloTopCurve)
    frameLoop = chain(...framePieces, C(low, dloBottom).slice().reverse())
    body(S_green, frame, [], { name: 'frame', layer: LAYER.BODY_PAINT, part: PART.BODY })
    // Glass and gloss-black pillars inside the daylight opening.
    // Straight-edged pillars use polyLoop so they never bulge into fat ovals.
    const win = (pts, layer, part, extra = {}) => {
      const raw = extra.straight ? polyLoop(low, pts, 1.4) : chain(C(low, pts, { closed: true }))
      const loop = insetLoop(raw, 0.08)
      if (layer === LAYER.GLASS) glassLoops.push(loop)
      return emit(S_green, loop, [], { layer, part, edge: 1.0, inner: 4.4, maxEdge: 6, roll: 0.10, depth: 0.4, offset: layer === LAYER.GLASS ? -0.22 : 0.02, ...extra })
    }
    win([['S', 86.2, belt + 0.05], ['S', 120.4, belt + 0.05], ['S', 120.6, 51.2], ['S', 114, 56.4], ['S', 108, 59.1], ['S', 100, 60.6], ['S', 86.2, 61.3]], LAYER.GLASS, PART.DOOR_FR, { straight: true })
    win([['S', 120.4, belt + 0.05], ['S', 127.2, 46.25], ['S', 125, 48.5], ['S', 120.6, 51.2]], LAYER.TRIM_MATTE, PART.DOOR_FR, { straight: true })
    win([['S', 81.8, belt + 0.08], ['S', 86.2, belt + 0.05], ['S', 86.2, 61.3], ['S', 82.0, 61.35]], LAYER.TRIM_MATTE, PART.DOOR_RR, { straight: true })
    win([['S', 59.2, belt + 0.16], ['S', 81.8, belt + 0.08], ['S', 82.0, 61.35], ['S', 70, 61.3], ['S', 59.4, 61.1]], LAYER.GLASS, PART.DOOR_RR, { straight: true })
    win([['S', 54.6, belt + 0.24], ['S', 59.2, belt + 0.16], ['S', 59.4, 61.1], ['S', 55.2, 60.9]], LAYER.TRIM_MATTE, PART.DOOR_RR, { straight: true })
    win([['S', 54.6, belt + 0.24], ['S', 55.2, 60.9], ['S', 50, 60.7], ['S', 41, 59.2], ['S', 35, 55.9], ['S', 31.4, 51.4], ['S', 29.9, 49.6], ['S', 34, 48.3], ['S', 42, 47.1], ['S', 49.6, belt + 0.35]], LAYER.GLASS, PART.GLASS_FIXED, { straight: true })
    // Beltline and window surround mouldings (gloss black shadow line).
    const strip = (pts, part, w = 0.45) => {
      const path = spline(pts.map(L), { step: 2.5 }).map(([s, y]) => add(S_green.point(s, y), S_green.normal(s, y), 0.15))
      sweep(mesh, path, [[w, 0.18], [-w, 0.18], [-w, -0.12], [w, -0.12]], { layer: LAYER.TRIM_MATTE, part, up: [0, 1, 0] })
    }
    strip([['S', 127.0, belt + 0.1], ['S', 110, belt + 0.1], ['S', 87.0, belt + 0.1]], PART.DOOR_FR)
    strip([['S', 86.8, belt + 0.12], ['S', 70, belt + 0.15], ['S', 50.0, belt + 0.38]], PART.DOOR_RR)
    strip([['S', 86.8, 61.75], ['S', 100, 61.1], ['S', 108, 59.6], ['S', 114, 56.9], ['S', 120, 52.7], ['S', 125, 48.9]], PART.DOOR_FR, 0.35)
    strip([['S', 50.2, 61.1], ['S', 65, 61.65], ['S', 86.6, 61.75]], PART.DOOR_RR, 0.35)
  }
  // ------------------------------------------------------------ hood
  {
    const hoodStartSY = L(hoodSide[0])
    const lampOverPts = lampTopSY.filter(([s]) => s <= hoodStartSY[0] + 0.5).map(([s, y]) => {
      const p = S_low.point(s, y)
      return ['X', p[0], p[1] + 0.25, p[2]]
    })
    const outline = chain(
      C(top, [['X', 138.4, 0, 46], ['X', noseMeet3[0][0], 0, 46]]),
      C(top, bumperTop),
      C(top, lampOverPts),
      C(top, hoodSide),
      C(top, [['X', ...hoodSide3[hoodSide3.length - 1]], ['T', 133.4, 70.4], ['T', 136.6, 62], ['T', 138.1, 52], ['T', 138.4, 46]]),
    )
    body(S_hood, outline, [], { name: 'hood', layer: LAYER.BODY_PAINT, part: PART.HOOD, edge: 1.3, inner: 3.0 })
    // Cowl: matte plastic between the hood and the windshield foot.
    const cowl = chain(C(top, [['T', 138.0, 46], ['T', 137.7, 56], ['T', 136.2, 64], ['T', 133.0, 70.6], ['T', 131, 73.4]]), C(top, [['T', 130.2, 73.0], ['T', 133.0, 66], ['T', 134.4, 58], ['T', 134.7, 46]]))
    emit(S_hood, insetLoop(cowl, 0.12, pinMid(top)), [], { layer: LAYER.TRIM_MATTE, part: PART.BODY, offset: -0.8, edge: 1, inner: 2.4 })
  }
  // ------------------------------------------------------------ windshield, roof, rear glass
  const fritChart = mesh.chart('frit', LAYER.TRIM_MATTE, SUBROLE.FRIT)
  const glassWithFrit = (surf, loop, part, band = 1.4) => {
    const keepMid = onMid(surf.frame)
    const outer = insetLoop(loop, 0.08, pinMid(surf.frame))
    const inner = insetLoop(loop, 0.08 + band, pinMid(surf.frame))
    emit(surf, inner, [], { layer: LAYER.GLASS, part, edge: 1.4, inner: 4.6, maxEdge: 6 })
    // Build the frit border as a clean C-shaped quad strip strictly along the non-mid
    // perimeter (starting at one mid endpoint, going outboard, ending at the other mid endpoint).
    const openArc = (poly) => {
      const n = poly.length
      // Find the contiguous run of non-mid vertices (and include the two flanking mid vertices).
      let startMid = -1
      for (let i = 0; i < n; i++) {
        if (keepMid(poly[i]) && !keepMid(poly[(i + 1) % n])) { startMid = i; break }
      }
      if (startMid < 0) return poly
      const out = [poly[startMid]]
      for (let k = 1; k < n; k++) {
        const pt = poly[(startMid + k) % n]
        out.push(pt)
        if (keepMid(pt)) break
      }
      return out
    }
    const sampleArc = (arc, count) => {
      const lens = [0]
      for (let i = 1; i < arc.length; i++) lens.push(lens[i - 1] + Math.hypot(arc[i][0] - arc[i - 1][0], arc[i][1] - arc[i - 1][1]))
      const total = lens[lens.length - 1] || 1
      const pts = []
      let j = 0
      for (let k = 0; k <= count; k++) {
        const d = (k / count) * total
        while (j < lens.length - 2 && lens[j + 1] < d) j++
        const seg = lens[j + 1] - lens[j] || 1e-9
        const t = clamp((d - lens[j]) / seg, 0, 1)
        pts.push([arc[j][0] + (arc[j + 1][0] - arc[j][0]) * t, arc[j][1] + (arc[j + 1][1] - arc[j][1]) * t])
      }
      return pts
    }
    const N = 40
    const outArc = sampleArc(openArc(outer), N)
    const inArc = sampleArc(openArc(inner), N)
    const dSame = Math.hypot(outArc[0][0] - inArc[0][0], outArc[0][1] - inArc[0][1])
    const dRev = Math.hypot(outArc[0][0] - inArc[N][0], outArc[0][1] - inArc[N][1])
    if (dRev < dSame) inArc.reverse()
    gridPatch(mesh, N, 1, (u, v) => {
      const idx = Math.round(u * N)
      const [su, sv] = v < 0.5 ? outArc[idx] : inArc[idx]
      const p = add(surf.point(su, sv), surf.normal(su, sv), 0.03)
      const n = surf.normal(su, sv)
      return { p, n, uv: [0.42 + 0.14 * (0.5 + 0.5 * Math.sin(u * 14)), v * 0.44 + 0.01] }
    }, { layer: LAYER.TRIM_MATTE, subrole: SUBROLE.FRIT, part, chart: fritChart })
  }
  glassWithFrit(S_ws, chain(C(top, [['X', 134.7, 0, 46], ['X', 134.4, 0, 58], ['X', 133.4, 0, 66], ['X', 131.6, 0, 71], ['X', 129, 0, 73.2], ['X', 124, 0, 73.0], ['X', 119, 0, 72.2], ['X', 115.6, 0, 70.6], ['X', 113.6, 0, 68.4], ['X', 113.1, 0, 62], ['X', 112.9, 0, 46]].map(([k, x, y, z]) => [k, x, y, z]))), PART.GLASS_FIXED)
  glassWithFrit(S_rg, chain(C(rearFrame, [['X', 0, 48.7, 46], ['X', 0, 48.5, 60], ['X', 0, 48.7, 66.5], ['X', 0, 50.2, 70.2], ['X', 0, 54, 70.8], ['X', 0, 58.2, 69.6], ['X', 0, 61.0, 66.8], ['X', 0, 61.8, 60], ['X', 0, 62.0, 46]])), PART.GLASS_FIXED, 1.2)
  {
    const roof = chain(C(top, [['X', 112.9, 0, 46], ['X', 113.2, 0, 62], ['X', 114.6, 0, 68.6], ['X', 110, 0, 69.3], ['X', 70, 0, 69.4], ['X', 30, 0, 69.3], ['X', 20, 0, 68.6], ['X', 18.8, 0, 62], ['X', 18.6, 0, 46]]))
    body(S_roof, roof, [], { name: 'roof', layer: LAYER.BODY_PAINT, part: PART.BODY, depth: 1.8, edge: 1.8, inner: 3.6 })
    // Painted upper tailgate roof spoiler bridging smoothly from the roof trailing edge over the top of the rear glass.
    const spoilerZ = [46, 52, 58, 63, 66.8, 69.2]
    gridPatch(mesh, spoilerZ.length - 1, 3, (u, v) => {
      const idx = u * (spoilerZ.length - 1), i0 = Math.min(spoilerZ.length - 2, Math.floor(idx)), f = idx - i0
      const z = spoilerZ[i0] + (spoilerZ[i0 + 1] - spoilerZ[i0]) * f
      const xRoof = 18.6 + (z > 62 ? (z - 62) * 0.22 : 0)
      const yRoof = S_roof.height(xRoof, z)
      const yGlass = 62.0 - Math.max(0, (z - 58) / 11.5) ** 2 * 2.2
      const xGlass = -S_rg.height(Math.min(z, 68), yGlass)
      const xLip = Math.min(xRoof - 3.8, xGlass - 1.4)
      const yLip = yRoof - 0.55
      const pts = [
        [xRoof + 0.4, yRoof, z],
        [xLip + 1.2, yRoof - 0.15, z],
        [xLip, yLip, z],
        [xGlass + 0.4, yGlass - 0.1, z],
      ]
      const ns = [
        S_roof.normal(xRoof, z),
        norm([-0.15, 0.98, 0]),
        norm([-0.95, 0.25, 0]),
        norm([-0.3, -0.95, 0]),
      ]
      const k = Math.round(v * 3)
      return { p: pts[k], n: ns[k] }
    }, { layer: LAYER.BODY_PAINT, part: PART.TAILGATE })
    // Roof rails and the drip moulding.
    const rail = spline([[34, 67.8], [50, 67.9], [80, 67.9], [101, 67.6]], { step: 3 }).map(([x, z]) => [x, S_roof.height(x, z) + 0.75, z])
    sweep(mesh, rail, [[0.55, 0.45], [-0.55, 0.45], [-0.6, -0.4], [0.6, -0.4]], { layer: LAYER.CHROME_METAL, part: PART.BODY, up: [0, 1, 0] })
    for (const x of [35.2, 100]) sweep(mesh, [[x - 1.6, S_roof.height(x, 67.8) - 0.1, 67.8], [x + 1.6, S_roof.height(x, 67.8) - 0.1, 67.8]], [[0.5, 0.9], [-0.5, 0.9], [-0.5, -0.2], [0.5, -0.2]], { layer: LAYER.TRIM_MATTE, part: PART.BODY, up: [0, 1, 0] })
    const drip = spline([[113, 69.8], [90, 70.1], [60, 70.1], [30, 69.9], [20, 69.3]], { step: 3 }).map(([x, z]) => [x, S_roof.height(x, 69.5) - 0.25, z])
    sweep(mesh, drip, [[0.35, 0.25], [-0.35, 0.25], [-0.35, -0.3], [0.35, -0.3]], { layer: LAYER.TRIM_MATTE, part: PART.BODY, up: [0, 1, 0] })
  }
  // ------------------------------------------------------------ mirrors
  // Aerodynamic sculpted BMW G01 wing mirror: painted upper cap, matte black lower base,
  // clean flush glass, and tapered stalk anchored to the front window corner sail.
  {
    const c = [116.4, 47.4, 83.4], a = [3.6, 2.4, 5.4]
    const mirrorPt = (th, ph) => {
      const e = 0.62, cs = Math.cos(ph), sn = Math.sin(ph)
      const sgn = (x) => Math.sign(x) * Math.abs(x) ** e
      let dx = sgn(cs) * sgn(Math.cos(th)), dy = sgn(sn), dz = sgn(cs) * sgn(Math.sin(th))
      if (dx < 0) dx *= 0.28 // flat glass side faces rearward
      // Sweep outboard tip rearward and taper height slightly toward the outer edge.
      const outT = Math.max(0, dz)
      const px = c[0] + a[0] * dx - outT * 1.4
      const py = c[1] + a[1] * dy * (1 - outT * 0.18) + outT * 0.25
      const pz = c[2] + a[2] * dz
      return { p: [px, py, pz], n: norm([dx / a[0], dy / a[1], dz / a[2]]) }
    }
    // Painted upper shell (ph >= -0.15) and matte black lower housing (ph <= -0.15).
    gridPatch(mesh, 20, 6, (i, j) => mirrorPt(i * Math.PI * 2, -0.15 + j * (Math.PI / 2 + 0.15)), { layer: LAYER.BODY_PAINT, part: PART.DOOR_FR, closedU: true, flip: true })
    gridPatch(mesh, 20, 4, (i, j) => mirrorPt(i * Math.PI * 2, -Math.PI / 2 + j * (Math.PI / 2 - 0.15)), { layer: LAYER.TRIM_MATTE, part: PART.DOOR_FR, closedU: true, flip: true })
    gridPatch(mesh, 10, 4, (i, j) => {
      const t = i - 0.5, s = j - 0.5
      const z = c[2] + t * a[2] * 1.55, y = c[1] + s * a[1] * 1.35 + Math.max(0, t) * 0.25
      const x = c[0] - a[0] * 0.30 - Math.max(0, t) * 1.4
      return { p: [x, y, z], n: [-1, 0, 0] }
    }, { layer: LAYER.CHROME_METAL, part: PART.DOOR_FR })
    const stalkBase = [121.0, 46.4, sideZ(121.0, 46.4) - 0.5]
    sweep(mesh, [stalkBase, [118.4, 46.2, 78.6], [116.8, 46.4, 81.2]], [[1.4, 0.55], [-1.3, 0.45], [-1.3, -0.45], [1.4, -0.55]], { layer: LAYER.TRIM_MATTE, part: PART.DOOR_FR, up: [0, 1, 0] })
  }

  // ------------------------------------------------------------ wheel arch liners
  for (const w of [front, rear]) {
    gridPatch(mesh, 20, 2, (i, j) => {
      const a = (-12 + 204 * i) * Math.PI / 180, r = w.r + 0.35
      return { p: [w.x + Math.cos(a) * r, w.y + Math.sin(a) * r, MID + 22 + j * 14.5], n: [-Math.cos(a), -Math.sin(a), 0] }
    }, { layer: LAYER.TRIM_MATTE, part: PART.BODY })
  }

  // ------------------------------------------------------------ cockpit surround
  // Inner trim sealing every opening from the cabin side: pillars, roof rails,
  // window reveals, the headliner, the windshield header, the cowl return to
  // the dash, door-card caps and A-pillar bolsters.
  const IN = 1.6
  const cockpit = { layer: LAYER.CABIN_SHELL, part: PART.COCKPIT }
  {
    if (!process.env.NO_SHELL) emit(S_green, insetLoop(frameLoop, 0.35), glassLoops.map((l) => insetLoop(l, -0.25)), { ...cockpit, offset: -IN, flip: true, edge: 1.1, inner: 5.2, maxEdge: 3 })
    // Window reveals from the glass edge to the inner trim (true perpendicular normals, zero sawtooth).
    for (const loop of glassLoops) {
      const ring = simplifyLoop(resampleLoop(loop, 1.4), 0.06, 6)
      const pts = ring.map(([s, y]) => S_green.point(s, y))
      const dirs = ring.map(([s, y]) => S_green.normal(s, y))
      revealStrip(pts, dirs, -0.3, -IN, { ...cockpit, closedU: true })
    }
    // Headliner under the roof skin.
    const liner = chain(C(top, [['X', 113.6, 0, 46], ['X', 113.9, 0, 61], ['X', 115, 0, 67.6], ['X', 70, 0, 68.2], ['X', 22, 0, 67.6], ['X', 20, 0, 61], ['X', 19.8, 0, 46]]))
    emit(S_roof, insetLoop(liner, 0.2, pinMid(top)), [], { ...cockpit, offset: -IN, flip: true, edge: 2, inner: 4 })
    // Windshield surround: header and pillar returns from the glass edge to the inner trim.
    const wsSide = spline([[131.6, 70.6], [128.8, 73.0], [124, 72.8], [119, 72.0], [115.6, 70.4], [113.7, 68.2], [113.2, 62], [113.0, 46]], { step: 1.4 })
    revealStrip(
      wsSide.map(([x, z]) => [x, S_ws.height(x, z), z]),
      wsSide.map(([x, z]) => S_ws.normal(x, z)),
      -0.25, -IN - 0.15, { ...cockpit, flipNormal: true },
    )
    // Seamless curved inner A-pillar sleeve bridging from the windshield inner return
    // across to the front side-window A-pillar reveal and down to the dash/door-card corner.
    const apWs = spline([[131.6, 70.6], [128.8, 73.0], [124, 72.8], [119, 72.0], [115.6, 70.4], [113.7, 68.2]], { step: 1.8 })
    const apDlo = spline([[127.4, 46.2], [125, 48.6], [120, 52.4], [114, 56.6], [108, 59.3]], { step: 1.8 })
    const apN = 12
    const sampleLin = (arr, t) => {
      const f = clamp(t, 0, 1) * (arr.length - 1), i0 = Math.min(arr.length - 2, Math.floor(f)), a = f - i0
      return [arr[i0][0] + (arr[i0 + 1][0] - arr[i0][0]) * a, arr[i0][1] + (arr[i0 + 1][1] - arr[i0][1]) * a]
    }
    gridPatch(mesh, apN, 3, (u, v) => {
      const [wx, wz] = sampleLin(apWs, u)
      const pWs = add([wx, S_ws.height(wx, wz), wz], S_ws.normal(wx, wz), -IN - 0.1)
      const [dx, dy] = sampleLin(apDlo, u)
      const [ds, dyy] = L(['S', dx, dy])
      const pDlo = add(S_green.point(ds, dyy), S_green.normal(ds, dyy), -IN)
      const p = add(pWs, sub(pDlo, pWs), v)
      const crown = Math.sin(Math.PI * v) * 0.35
      return { p: [p[0] - crown * 0.4, p[1], p[2] - crown], n: norm([-0.45, -0.15, -0.88]) }
    }, { ...cockpit, orient: false, flip: true })
    // Lower A-pillar foot seal: drops straight from the base of the windshield/A-pillar
    // return down behind the dash endcap and door card so zero sidewalk/sky leaks at the lower corner.
    {
      const footTop = [
        add([131.6, S_ws.height(131.6, 70.6), 70.6], S_ws.normal(131.6, 70.6), -IN),
        add([129.8, S_ws.height(129.8, 72.4), 72.4], S_ws.normal(129.8, 72.4), -IN),
        add(S_green.point(...L(['S', 127.4, 46.2])), S_green.normal(...L(['S', 127.4, 46.2])), -IN),
        add(S_green.point(...L(['S', 122.0, belt + 0.1])), S_green.normal(...L(['S', 122.0, belt + 0.1])), -IN),
      ]
      gridPatch(mesh, footTop.length - 1, 2, (u, v) => {
        const idx = Math.round(u * (footTop.length - 1))
        const topP = footTop[idx]
        const botP = [topP[0] - 2.6, 41.2, topP[2] - 0.6]
        return { p: add(topP, sub(botP, topP), v), n: norm([-0.35, 0.15, -0.92]) }
      }, { ...cockpit, orient: false, flip: true })
    }
    // Cowl: the lower return rolls down and back onto the dash top (kept inside baseline support).
    const wsFoot = spline([[134.5, 46], [134.3, 54], [133.9, 61], [133.0, 66], [131.6, 70.6]], { step: 1.6 })
    gridPatch(mesh, wsFoot.length - 1, 3, (i, j) => {
      const [x, z] = wsFoot[Math.round(i * (wsFoot.length - 1))]
      const p = [x, S_ws.height(x, z), z], n = S_ws.normal(x, z)
      const k = Math.round(j * 3)
      const steps = [add(p, n, -0.25), add(p, n, -IN), add(add(p, n, -IN - 0.3), [-2.2, -1.6, 0]), add(add(p, n, -IN - 0.4), [-4.2, -2.5, 0])]
      return { p: steps[k], n: mul(norm(add(n, [0.5, 0.5, 0], k / 3)), -1) }
    }, { ...cockpit, orient: false, flip: true })
    // Door-card caps along the beltline.
    const beltPath = spline([[127.2, belt + 0.1], [110, belt + 0.1], [87, belt + 0.1], [60, belt + 0.2], [50, belt + 0.4], [42, 47.1], [34, 48.3], [30, 49.4]], { step: 2.4 })
    gridPatch(mesh, beltPath.length - 1, 2, (i, j) => {
      const [x, y] = beltPath[Math.round(i * (beltPath.length - 1))]
      const [s, yy] = L(['S', x, y])
      const p = S_green.point(s, yy), n = S_green.normal(s, yy)
      const steps = [add(p, n, -0.3), add(add(p, n, -IN), [0, -0.5, 0]), add(add(p, n, -IN - 2.4), [0, -0.9, 0])]
      return { p: steps[Math.round(j * 2)], n: [0, 1, 0] }
    }, cockpit)
    // Rear glass return (true perpendicular normals, zero sawtooth).
    const rg = [[46, 48.9], [60, 48.7], [66.3, 48.9], [69.9, 50.4], [70.5, 54], [69.4, 58], [66.6, 60.8], [60, 61.6], [46, 61.8]]
    const rgPath = spline(rg, { step: 2.4 })
    revealStrip(
      rgPath.map(([z, y]) => [-S_rg.height(z, y), y, z]),
      rgPath.map(([z, y]) => S_rg.normal(z, y)),
      -0.25, -IN, { ...cockpit },
    )
  }

  // Mirror the right half; lens charts swap sides.
  const rename = (chart) => chart && chart.name === 'lampFR' ? mesh.chart('lampFL', LAYER.LAMP, SUBROLE.LAMP_FL)
    : chart && chart.name === 'lampRR' ? mesh.chart('lampRL', LAYER.LAMP, SUBROLE.LAMP_RL) : chart
  mesh.mirror(first, rename, { [PART.DOOR_FR]: PART.DOOR_FL, [PART.DOOR_RR]: PART.DOOR_RL })

  // ------------------------------------------------------------ engine bay
  // A compact inline six under the closed hood, inside the fenders and behind the kidneys.
  {
    const bay = { part: PART.ENGINE_BAY }
    const box = (lo, hi, layer, r = 0.6) => {
      const c = lo.map((v, i) => (v + hi[i]) / 2), h = hi.map((v, i) => (v - lo[i]) / 2)
      gridPatch(mesh, 8, 4, (i, j) => {
        const th = i * Math.PI * 2, ph = -Math.PI / 2 + j * Math.PI
        const sg = (x, e) => Math.sign(x) * Math.abs(x) ** e
        const e = clamp(r, 0.15, 1)
        const d = [sg(Math.cos(ph), e) * sg(Math.cos(th), e), sg(Math.sin(ph), e), sg(Math.cos(ph), e) * sg(Math.sin(th), e)]
        return { p: c.map((v, k) => v + h[k] * d[k]), n: norm(d.map((v, k) => v / h[k])) }
      }, { layer, ...bay, closedU: true })
    }
    box([147, 17.5, MID - 9.5], [167, 30, MID + 6], LAYER.TRIM_MATTE, 0.35) // block and head
    box([146.5, 15.5, MID - 8], [168, 18, MID + 5], LAYER.TRIM_MATTE, 0.3) // sump
    box([148, 29.6, MID - 8.2], [166.5, 32.6, MID + 4.6], LAYER.CHROME_METAL, 0.3) // valve cover
    for (let x = 150; x < 166; x += 4.8) box([x, 32.2, MID - 7.4], [x + 0.6, 33.0, MID + 3.8], LAYER.CHROME_METAL, 0.6) // ribs
    for (let k = 0; k < 6; k++) {
      const x = 149.6 + k * 2.9
      sweep(mesh, spline([[0, 0], [2.2, 2.6], [5.6, 2.8], [8.6, 0.8]], { step: 1.1 }).map(([a, b]) => [x, 30 + b, MID + 5.6 + a]), [[0.55, 0], [0, 0.55], [-0.55, 0], [0, -0.55]], { layer: LAYER.CHROME_METAL, ...bay, up: [1, 0, 0] })
    }
    box([147, 25, MID + 13.6], [167, 31, MID + 18.4], LAYER.TRIM_MATTE, 0.4) // plenum
    for (const z of [MID - 22.5, MID + 22.5]) {
      gridPatch(mesh, 14, 2, (i, j) => {
        const a = i * Math.PI * 2, r = 3.4 - j * 0.4
        return { p: [145 + Math.cos(a) * r, 24 + j * 13.4, z + Math.sin(a) * r], n: [Math.cos(a), 0, Math.sin(a)] }
      }, { layer: LAYER.TRIM_MATTE, ...bay, closedU: true })
    }
    sweep(mesh, [[145, 38.4, MID - 22.5], [143.6, 38.6, MID], [145, 38.4, MID + 22.5]], [[0.7, 0.4], [-0.7, 0.4], [-0.7, -0.4], [0.7, -0.4]], { layer: LAYER.CHROME_METAL, ...bay, up: [0, 1, 0] })
    box([175.2, 15.5, MID - 22], [177.2, 34, MID + 22], LAYER.CHROME_METAL, 0.15) // radiator core
    box([172.2, 16.5, MID - 19], [175, 33, MID + 19], LAYER.TRIM_MATTE, 0.25) // fan shroud
    box([139.4, 31, MID + 15], [145.4, 38, MID + 24], LAYER.TRIM_MATTE, 0.3) // battery
    box([167.5, 29, MID - 24], [174, 36, MID - 13], LAYER.TRIM_MATTE, 0.45) // airbox
    sweep(mesh, spline3([[173.5, 22, MID - 12], [170, 20, MID - 10], [167, 21, MID - 8.6]], 1.2), [[0.8, 0], [0, 0.8], [-0.8, 0], [0, -0.8]], { layer: LAYER.TRIM_MATTE, ...bay, up: [0, 1, 0] })
    sweep(mesh, spline3([[173.5, 31, MID + 12], [170.5, 33, MID + 9], [167.5, 31.5, MID + 6.2]], 1.2), [[0.8, 0], [0, 0.8], [-0.8, 0], [0, -0.8]], { layer: LAYER.TRIM_MATTE, ...bay, up: [0, 1, 0] })
    gridPatch(mesh, 4, 4, (i, j) => ({ p: [138.6, 16 + 24 * j, MID - 26 + 52 * i], n: [1, 0, 0] }), { layer: LAYER.TRIM_MATTE, ...bay }) // firewall
    for (const side of [-1, 1]) gridPatch(mesh, 6, 3, (i, j) => ({ p: [139 + 38 * i, 18 + 20 * j, MID + side * (27.5 - 3 * j)], n: [0, 0.15, -side] }), { layer: LAYER.TRIM_MATTE, ...bay })
  }


  // ------------------------------------------------------------ centre pieces
  const badges = {}
  {
    // Raised roundels: front on the hood nose, rear on the tailgate.
    // Raised roundels laid onto their panel: the disc follows the surface so its
    // rim never sinks into the paint, with a bevelled chrome edge.
    const roundel = (name, centre, n, upHint, uDir, conform) => {
      const chart = mesh.chart(name, LAYER.BADGE_PLATE, SUBROLE.ROUNDEL)
      const r = 1.65
      n = norm([n[0], n[1], 0])
      const b = norm(sub(upHint, mul(n, dot(upHint, n)))), t = cross(b, n)
      const uAxis = dot(t, uDir) >= 0 ? t : mul(t, -1)
      gridPatch(mesh, 28, 3, (i, j) => {
        const a = i * Math.PI * 2, rr = j === 0 ? r : r * 0.9 * Math.max(0, 1 - (j - 1 / 3) * 1.5)
        const flat = add(add(centre, uAxis, Math.cos(a) * rr), b, Math.sin(a) * rr)
        const { p, n: sn } = conform(flat)
        const rim = j === 0 ? 0.07 : 0.24
        const radial = add(mul(uAxis, Math.cos(a)), b, Math.sin(a))
        const uv = [0.5 + Math.cos(a) * rr / r * 0.4, 0.5 + Math.sin(a) * rr / r * 0.4]
        return { p: add(p, sn, rim), n: norm(add(sn, radial, j === 0 ? 0.9 : j < 0.5 ? 0.25 : 0)), uv }
      }, { layer: LAYER.BADGE_PLATE, subrole: SUBROLE.ROUNDEL, part: name === 'roundelFront' ? PART.HOOD : PART.TAILGATE, chart })
      const c = conform(centre)
      badges[name] = { centre: add(c.p, c.n, 0.24), normal: c.n, radius: r }
    }
    // Place front roundel cleanly on the hood nose with painted margin above the shut line.
    const fx = Math.min(180.2, noseMeet3[0][0] - 1.85), fz = MID
    const fy = S_hood.height(fx, fz)
    roundel('roundelFront', [fx, fy, fz], S_hood.normal(fx, fz), [1, 0.2, 0], [0, 0, 1], ([x, , z]) => ({ p: S_hood.point(x, z), n: S_hood.normal(x, z) }))
    const [rs, ry] = L(['R', MID, 44.4])
    const rearConform = (q) => { const { p, n } = S_low_sym(q); return { p: add(p, n, 0.25), n } }
    roundel('roundelRear', [...add(S_low.point(rs, ry), S_low.normal(rs, ry), 0.25).slice(0, 2), MID], S_low.normal(rs, ry), [0, 1, 0], [0, 0, -1], rearConform)
    // Rear plate cleanly centered and symmetric in the tailgate pocket.
    const plate = mesh.chart('plateRear', LAYER.BADGE_PLATE, SUBROLE.PLATE_REAR)
    const z0 = MID - 10.4, z1 = MID + 10.4, y0 = 29.5, y1 = 33.9
    const plateAt = (z, y) => {
      const { p, n } = S_low_sym([4, y, z])
      return add(p, n, -0.18)
    }
    gridPatch(mesh, 10, 2, (i, j) => {
      const z = z0 + (z1 - z0) * i, y = y0 + (y1 - y0) * j
      return { p: plateAt(z, y), n: [-1, 0, 0], uv: [1 - i, j] }
    }, { layer: LAYER.BADGE_PLATE, subrole: SUBROLE.PLATE_REAR, part: PART.TAILGATE, chart: plate, flip: true })
    badges.plateRear = { centre: plateAt(MID, (y0 + y1) / 2) }
    // Shark fin.
    gridPatch(mesh, 10, 6, (i, j) => {
      const x = 29.6 + 7.2 * i, a = Math.PI * j
      const hgt = 2.8 * Math.sin(Math.PI * Math.min(1, (i * 1.08))) ** 0.6 * (0.35 + 0.65 * i)
      const w = 1.3 * Math.sin(Math.PI * Math.min(1, i * 1.05)) ** 0.5
      const base = S_roof.height(x, MID) - 0.1
      return { p: [x, base + Math.sin(a) * hgt, MID + Math.cos(a) * w], n: norm([0.2 - i * 0.3, Math.sin(a), Math.cos(a)]) }
    }, { layer: LAYER.BODY_PAINT, part: PART.BODY })
    // Rear wiper arm resting on the glass.
    const wiper = [[54.4, 49.6], [50, 50.2], [44, 51.0], [37.6, 51.6]].map(([z, y]) => [-S_rg.height(z, y) - 0.45, y, z])
    sweep(mesh, wiper, [[0.35, 0.3], [-0.35, 0.3], [-0.35, -0.2], [0.35, -0.2]], { layer: LAYER.TRIM_MATTE, part: PART.TAILGATE, up: [-1, 0, 0] })
  }
  return { mesh, badges, surfaces: { S_low, S_hood, S_roof, S_ws, S_rg, S_green }, frames: { low }, to3, L, debug: { lensPath, lciInnerPiece, lciOuterPiece, seamTop, seamBottom, seamZ } }
}
