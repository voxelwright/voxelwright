// Reusable parametric 3D front grille builder for curve-sliced multi-part hero vehicles (#584).
// Driven declaratively by each vehicle's `grille` spec in `engine/sf/cars/*-cuts.mjs` so
// Cars #2-#11 only specify their own grille style, dimensions, nose curvature, and slat count.
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { HERO_SUBROLES } from '../page/hero-limits.mjs'

const TRIM_MATTE = 2
const CHROME_METAL = 3

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2])
  return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : [1, 0, 0]
}
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)

/** Evaluates the smooth nose surface X(y, |dz|) and its approximate outward unit normal. */
export function grilleNoseX(spec, y, dzAbs) {
  return spec.x0 - spec.zCurve * dzAbs * dzAbs + spec.rake * (y - spec.yRef)
}

function grilleNoseNormal(spec, dzSigned) {
  // Surface f(x, y, z) = x - (x0 - zCurve * dz^2 + rake * (y - yRef)) = 0
  // grad f = [1, -rake, 2 * zCurve * dzSigned]
  return norm([1, -spec.rake, 2 * spec.zCurve * dzSigned])
}

/**
 * Generates the 16-point angular G01 LCI hexagonal-shoulder kidney outline in `(dz >= 0, y)` space.
 * Ordered clockwise in `(dz, y)` when viewed from the front (`+x`).
 */
function kidneyOuterProfile(spec) {
  const iz = spec.innerZ
  const oz = spec.outerZ
  const yb = spec.yBot
  const yt = spec.yTop
  const h = yt - yb
  const w = oz - iz
  return [
    [iz, yt - h * 0.095],
    [iz + w * 0.11, yt - h * 0.020],
    [iz + w * 0.28, yt],
    [oz - w * 0.30, yt],
    [oz - w * 0.10, yt - h * 0.055],
    [oz - w * 0.01, yt - h * 0.175],
    [oz, yt - h * 0.335],
    [oz - w * 0.038, yb + h * 0.355],
    [oz - w * 0.105, yb + h * 0.155],
    [oz - w * 0.215, yb + h * 0.035],
    [oz - w * 0.38, yb],
    [iz + w * 0.24, yb],
    [iz + w * 0.085, yb + h * 0.042],
    [iz, yb + h * 0.145],
    [iz, yb + h * 0.43],
    [iz, yt - h * 0.30],
  ]
}

/**
 * The kidney aperture outline in `(dz, y)` fine cells, grown outward by `grow` (negative shrinks), so masks and
 * label cuts can follow the exact parametric surround instead of a rectangle that peeks out past its corners.
 */
export function kidneyApertureLoop(spec, grow = 0) {
  return insetLoop2D(kidneyOuterProfile(spec), -grow)
}

/** Insets a closed 2D `(dz, y)` clockwise loop inward by `amount` along smoothed miter normals. */
function insetLoop2D(pts, amount) {
  const n = pts.length
  const out = []
  for (let i = 0; i < n; i++) {
    const prev = pts[(i + n - 1) % n]
    const cur = pts[i]
    const next = pts[(i + 1) % n]
    const e0 = [cur[0] - prev[0], cur[1] - prev[1]]
    const e1 = [next[0] - cur[0], next[1] - cur[1]]
    const l0 = Math.hypot(e0[0], e0[1]) || 1
    const l1 = Math.hypot(e1[0], e1[1]) || 1
    // Clockwise in (dz, y): inward normal is (+dy, -dx)
    const n0 = [e0[1] / l0, -e0[0] / l0]
    const n1 = [e1[1] / l1, -e1[0] / l1]
    const mx = n0[0] + n1[0]
    const my = n0[1] + n1[1]
    const ml = Math.hypot(mx, my) || 1
    const nx = mx / ml
    const ny = my / ml
    const cosHalf = clamp(nx * n0[0] + ny * n0[1], 0.55, 1.0)
    const scale = amount / cosHalf
    out.push([cur[0] + nx * scale, cur[1] + ny * scale])
  }
  return out
}

/** Finds the vertical `[yLo, yHi]` intersection of a vertical line `dz = targetDz` with a closed 2D loop. */
function verticalSpanInLoop(loop, targetDz) {
  let yLo = Infinity
  let yHi = -Infinity
  const n = loop.length
  for (let i = 0; i < n; i++) {
    const [z0, y0] = loop[i]
    const [z1, y1] = loop[(i + 1) % n]
    if ((z0 <= targetDz && z1 >= targetDz) || (z1 <= targetDz && z0 >= targetDz)) {
      const span = z1 - z0
      if (Math.abs(span) < 1e-6) {
        yLo = Math.min(yLo, y0, y1)
        yHi = Math.max(yHi, y0, y1)
      } else {
        const t = clamp((targetDz - z0) / span, 0, 1)
        const y = y0 + (y1 - y0) * t
        if (y < yLo) yLo = y
        if (y > yHi) yHi = y
      }
    }
  }
  return yLo < yHi ? [yLo, yHi] : null
}

/** Signed distance (> 0 inside) to a closed 2D clockwise `(dz, y)` polygon. */
function signedDistInsideLoop2D(loop, dz, y) {
  let inside = false
  let minDist2 = Infinity
  const n = loop.length
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = loop[i]
    const [xj, yj] = loop[j]
    if (((yi > y) !== (yj > y)) && (dz < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside
    }
    const dx = xj - xi
    const dy = yj - yi
    const len2 = dx * dx + dy * dy
    const t = len2 > 1e-9 ? clamp(((dz - xi) * dx + (y - yi) * dy) / len2, 0, 1) : 0
    const px = xi + dx * t - dz
    const py = yi + dy * t - y
    const d2 = px * px + py * py
    if (d2 < minDist2) minDist2 = d2
  }
  const d = Math.sqrt(minDist2)
  return inside ? d : -d
}

/**
 * Cleanly recesses the old AI-GLB kidney-slat bump vertices inside the grille aperture
 * rearward behind the new 3D grille's dark radiator backing plate so there is zero z-fighting
 * while preserving the outer painted nose silhouette.
 */
export function recessGrilleCavity(exterior, spec) {
  if (!spec || spec.style !== 'twin-kidney') return exterior
  const outer = kidneyOuterProfile(spec)
  const positions = Float32Array.from(exterior.positions)
  const backTargetDepth = spec.backDepth + 0.55
  const mid = spec.mid
  const h = spec.yTop - spec.yBot
  const bridgeTop = spec.yTop - h * 0.08
  const bridgeBot = spec.yBot + h * 0.12

  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]
    const y = positions[i + 1]
    const z = positions[i + 2]
    const dz = Math.abs(z - mid)
    if (dz > spec.outerZ + 0.5 || y < spec.yBot - 0.5 || y > spec.yTop + 0.5) continue
    const xFront = grilleNoseX(spec, y, dz)
    // Monotonically shift the old GLB grille surface rearward behind the dark radiator backing plate
    // without crushing X-depth (preserving relative relief so no side-wall triangles collapse in f16).
    const xLo = xFront - 9.0
    const xFactor = clamp((x - xLo) / 6.0, 0, 1)
    if (xFactor <= 0) continue

    // Compute signed distance inside either the kidney loop or the connecting center bridge.
    let sd = signedDistInsideLoop2D(outer, dz, y)
    if (dz <= spec.innerZ + 0.35 && y >= bridgeBot && y <= bridgeTop) {
      const bridgeSd = Math.min(spec.innerZ + 0.35 - dz, y - bridgeBot, bridgeTop - y)
      if (bridgeSd > sd) sd = bridgeSd
    }
    if (sd <= 0) continue

    // Full recess inside the aperture (under slats & bridge); smooth ramp under the chrome surround rim.
    const w = clamp(sd / Math.max(0.35, spec.frameW * 0.72), 0, 1)
    const smoothW = w * w * (3 - 2 * w)
    const shift = (backTargetDepth + 0.45) * smoothW * xFactor
    if (shift > 0) {
      positions[i] = Math.f16round(x - shift)
    }
  }
  return { ...exterior, positions }
}

/**
 * Builds a symmetric parametric 3D twin-kidney grille (~500-650 tris) tagged with `spec.part`
 * (`HERO_PART_ID.FRONT_BUMPER` by default so it detaches cleanly with the bumper in crashes/wrecks).
 */
export function buildHeroGrille(spec) {
  if (!spec || spec.style !== 'twin-kidney') return null
  const part = spec.part ?? HERO_PART_ID.FRONT_BUMPER
  const mid = spec.mid
  const outer = kidneyOuterProfile(spec)
  const inner = insetLoop2D(outer, spec.frameW)
  const skirt = insetLoop2D(outer, -0.22)
  const crown = outer.map((p, i) => [p[0] + (inner[i][0] - p[0]) * 0.48, p[1] + (inner[i][1] - p[1]) * 0.48])

  const vertices = []
  const triangles = []

  const addVert = (p, n, layer, subrole = 0, uv = [0, 0]) => {
    const id = vertices.length
    vertices.push({
      p: [Math.f16round(p[0]), Math.f16round(p[1]), Math.f16round(p[2])],
      n: norm(n),
      uv,
      layer,
      sub: subrole,
      part,
    })
    return id
  }

  // Winding-safe quad emitter: auto-aligns triangle orientation with the average vertex normal.
  const addQuad = (p0, p1, p2, p3, n0, n1, n2, n3, layer, subrole = 0) => {
    const a = addVert(p0, n0, layer, subrole)
    const b = addVert(p1, n1, layer, subrole)
    const c = addVert(p2, n2, layer, subrole)
    const d = addVert(p3, n3, layer, subrole)
    const avgN = [
      (n0[0] + n1[0] + n2[0] + n3[0]) * 0.25,
      (n0[1] + n1[1] + n2[1] + n3[1]) * 0.25,
      (n0[2] + n1[2] + n2[2] + n3[2]) * 0.25,
    ]
    const triN = cross(sub(p1, p0), sub(p2, p0))
    if (dot(triN, avgN) >= 0) {
      triangles.push({ ids: [a, b, c], layer, sub: subrole, part }, { ids: [a, c, d], layer, sub: subrole, part })
    } else {
      triangles.push({ ids: [a, c, b], layer, sub: subrole, part }, { ids: [a, d, c], layer, sub: subrole, part })
    }
  }

  const addFlatQuad = (p0, p1, p2, p3, n, layer, subrole = 0) => {
    const un = norm(n)
    addQuad(p0, p1, p2, p3, un, un, un, un, layer, subrole)
  }

  // ── 1. Sculpted brushed pearl-chrome twin-kidney surrounds (100% symmetric across MID) ──
  const nPts = outer.length
  for (const side of [-1, 1]) {
    const rings = [
      // Ring 0: outer anchor skirt embedded into the bumper paint (zero gaps)
      skirt.map(([dz, y], i) => {
        const z = mid + side * dz
        const dir2 = [outer[i][0] - inner[i][0], outer[i][1] - inner[i][1]]
        const dLen = Math.hypot(dir2[0], dir2[1]) || 1
        return {
          p: [grilleNoseX(spec, y, dz) - spec.skirtDepth, y, z],
          n: norm([0.15, dir2[1] / dLen, side * (dir2[0] / dLen)]),
        }
      }),
      // Ring 1: outer chrome bevel shoulder
      outer.map(([dz, y], i) => {
        const z = mid + side * dz
        const dir2 = [outer[i][0] - inner[i][0], outer[i][1] - inner[i][1]]
        const dLen = Math.hypot(dir2[0], dir2[1]) || 1
        const baseN = grilleNoseNormal(spec, side * dz)
        return {
          p: [grilleNoseX(spec, y, dz) + spec.frameProud * 0.58, y, z],
          n: norm([baseN[0] * 0.72, baseN[1] * 0.72 + (dir2[1] / dLen) * 0.65, baseN[2] * 0.72 + side * (dir2[0] / dLen) * 0.65]),
        }
      }),
      // Ring 2: proud front pearl-chrome crown (subtle upward bevel catchlight so studio tubes gleam head-on)
      crown.map(([dz, y]) => {
        const z = mid + side * dz
        const baseN = grilleNoseNormal(spec, side * dz)
        const yFrac = clamp((y - spec.yBot) / Math.max(1e-4, spec.yTop - spec.yBot), 0, 1)
        const nyTilt = (yFrac - 0.38) * 0.42
        return {
          p: [grilleNoseX(spec, y, dz) + spec.frameProud, y, z],
          n: norm([baseN[0], baseN[1] + nyTilt, baseN[2]]),
        }
      }),
      // Ring 3: inner chrome chamfer lip
      inner.map(([dz, y], i) => {
        const z = mid + side * dz
        const dir2 = [inner[i][0] - outer[i][0], inner[i][1] - outer[i][1]]
        const dLen = Math.hypot(dir2[0], dir2[1]) || 1
        const baseN = grilleNoseNormal(spec, side * dz)
        return {
          p: [grilleNoseX(spec, y, dz) + spec.frameProud * 0.30, y, z],
          n: norm([baseN[0] * 0.68, baseN[1] * 0.68 + (dir2[1] / dLen) * 0.68, baseN[2] * 0.68 + side * (dir2[0] / dLen) * 0.68]),
        }
      }),
      // Ring 4: deep inner dark cavity wall returning to the radiator backing
      inner.map(([dz, y], i) => {
        const z = mid + side * dz
        const dir2 = [inner[i][0] - outer[i][0], inner[i][1] - outer[i][1]]
        const dLen = Math.hypot(dir2[0], dir2[1]) || 1
        return {
          p: [grilleNoseX(spec, y, dz) - spec.backDepth, y, z],
          n: norm([0.12, dir2[1] / dLen, side * (dir2[0] / dLen)]),
        }
      }),
    ]

    const stripLayers = [CHROME_METAL, CHROME_METAL, CHROME_METAL, TRIM_MATTE]
    for (let r = 0; r < 4; r++) {
      const layer = stripLayers[r]
      for (let i = 0; i < nPts; i++) {
        const j = (i + 1) % nPts
        const a = rings[r][i]
        const b = rings[r][j]
        const c = rings[r + 1][j]
        const d = rings[r + 1][i]
        addQuad(a.p, b.p, c.p, d.p, a.n, b.n, c.n, d.n, layer, 0)
      }
    }
  }

  // ── 2. Connected one-piece pearl-chrome center bridge + gloss-black camera accent ──
  const h = spec.yTop - spec.yBot
  const brHalfZ = spec.innerZ + 0.12
  // G01 LCI: a slim bright one-piece bridge joins the kidneys; the camera is only a tiny dark dot in it.
  const camHalfZ = Math.min(0.22, spec.innerZ * 0.34)
  const bridgeTopY = spec.yTop - h * 0.11
  const bridgeBotY = spec.yBot + h * 0.13
  const camTopY = spec.yTop - h * 0.42
  const camBotY = spec.yBot + h * 0.47

  const bridgeFrontQuad = (z0, z1, y0, y1, proudOffset, layer) => {
    const p0 = [grilleNoseX(spec, y0, Math.abs(z0)) + proudOffset, y0, mid + z0]
    const p1 = [grilleNoseX(spec, y1, Math.abs(z0)) + proudOffset, y1, mid + z0]
    const p2 = [grilleNoseX(spec, y1, Math.abs(z1)) + proudOffset, y1, mid + z1]
    const p3 = [grilleNoseX(spec, y0, Math.abs(z1)) + proudOffset, y0, mid + z1]
    const bNorm = (z, y) => {
      const n = grilleNoseNormal(spec, z)
      const yFrac = clamp((y - spec.yBot) / Math.max(1e-4, spec.yTop - spec.yBot), 0, 1)
      return norm([n[0], n[1] + (yFrac - 0.35) * 0.38, n[2] + (z / Math.max(0.5, brHalfZ)) * 0.22])
    }
    addQuad(
      p0, p1, p2, p3,
      bNorm(z0, y0), bNorm(z0, y1),
      bNorm(z1, y1), bNorm(z1, y0),
      layer, 0,
    )
  }

  // Top & bottom chrome bridge plates + left/right chrome shoulders framing the dark center camera strip.
  bridgeFrontQuad(-brHalfZ, brHalfZ, camTopY, bridgeTopY, spec.frameProud * 0.96, CHROME_METAL)
  bridgeFrontQuad(-brHalfZ, brHalfZ, bridgeBotY, camBotY, spec.frameProud * 0.96, CHROME_METAL)
  bridgeFrontQuad(-brHalfZ, -camHalfZ, camBotY, camTopY, spec.frameProud * 0.94, CHROME_METAL)
  bridgeFrontQuad(camHalfZ, brHalfZ, camBotY, camTopY, spec.frameProud * 0.94, CHROME_METAL)
  // Top & bottom bridge return bevels anchoring into the painted nose.
  {
    const xT0 = grilleNoseX(spec, bridgeTopY, brHalfZ)
    const xB0 = grilleNoseX(spec, bridgeBotY, brHalfZ)
    addFlatQuad(
      [xT0 + spec.frameProud * 0.96, bridgeTopY, mid - brHalfZ],
      [xT0 - spec.skirtDepth, bridgeTopY + 0.35, mid - brHalfZ],
      [xT0 - spec.skirtDepth, bridgeTopY + 0.35, mid + brHalfZ],
      [xT0 + spec.frameProud * 0.96, bridgeTopY, mid + brHalfZ],
      [0.35, 0.94, 0], CHROME_METAL,
    )
    addFlatQuad(
      [xB0 + spec.frameProud * 0.96, bridgeBotY, mid - brHalfZ],
      [xB0 + spec.frameProud * 0.96, bridgeBotY, mid + brHalfZ],
      [xB0 - spec.skirtDepth, bridgeBotY - 0.35, mid + brHalfZ],
      [xB0 - spec.skirtDepth, bridgeBotY - 0.35, mid - brHalfZ],
      [0.35, -0.94, 0], CHROME_METAL,
    )
  }
  if (spec.centerCamera !== false) {
    // Dark gloss-black center camera accent plate recessed slightly behind the chrome bridge cheeks.
    const camProud = spec.frameProud * 0.56
    bridgeFrontQuad(-camHalfZ, camHalfZ, camBotY, camTopY, camProud, TRIM_MATTE)
    for (const s of [-1, 1]) {
      const zc = mid + s * camHalfZ
      const xBotOut = grilleNoseX(spec, camBotY, camHalfZ) + spec.frameProud * 0.94
      const xTopOut = grilleNoseX(spec, camTopY, camHalfZ) + spec.frameProud * 0.94
      const xBotIn = grilleNoseX(spec, camBotY, camHalfZ) + camProud
      const xTopIn = grilleNoseX(spec, camTopY, camHalfZ) + camProud
      addFlatQuad(
        [xBotOut, camBotY, zc],
        [xTopOut, camTopY, zc],
        [xTopIn, camTopY, zc],
        [xBotIn, camBotY, zc],
        [0.2, 0, -s * 0.98], CHROME_METAL,
      )
    }
  }

  // ── 3. Evenly spaced 3D beveled vertical slats (brushed pearl-chrome front + gloss-black cheeks) ──
  const slatCount = Math.max(1, spec.slatCount | 0)
  const slatMinDz = spec.innerZ + spec.frameW + 0.32
  const slatMaxDz = spec.outerZ - spec.frameW - 0.85
  const halfFace = spec.slatFaceW * 0.5
  const slatProud = spec.frameProud - spec.slatRecess

  for (const side of [-1, 1]) {
    for (let k = 0; k < slatCount; k++) {
      const frac = (k + 0.5) / slatCount
      const dz = slatMinDz + frac * (slatMaxDz - slatMinDz)
      const span = verticalSpanInLoop(inner, dz)
      if (!span) continue
      const y0 = span[0] - 0.25
      const y2 = span[1] + 0.25
      const y1 = (y0 + y2) * 0.5
      const zCenter = mid + side * dz
      const zL = zCenter - halfFace
      const zR = zCenter + halfFace
      const nFront = grilleNoseNormal(spec, side * dz)

      for (const [ya, yb] of [[y0, y1], [y1, y2]]) {
        const xfA = grilleNoseX(spec, ya, dz) + slatProud
        const xfB = grilleNoseX(spec, yb, dz) + slatProud
        const xbA = grilleNoseX(spec, ya, dz) - spec.slatDepth
        const xbB = grilleNoseX(spec, yb, dz) - spec.slatDepth

        // Brushed pearl-chrome front leading face (slight vertical crown curvature to catch overhead light).
        const nA = norm([nFront[0], nFront[1] + (clamp((ya - spec.yBot) / h, 0, 1) - 0.35) * 0.34, nFront[2]])
        const nB = norm([nFront[0], nFront[1] + (clamp((yb - spec.yBot) / h, 0, 1) - 0.35) * 0.34, nFront[2]])
        addQuad(
          [xfA, ya, zL],
          [xfB, yb, zL],
          [xfB, yb, zR],
          [xfA, ya, zR],
          nA, nB, nB, nA, CHROME_METAL, 0,
        )
        // Deep gloss-black side cheeks (left -z and right +z) giving true 3D depth in 3/4 views.
        addFlatQuad(
          [xbA, ya, zL],
          [xbB, yb, zL],
          [xfB, yb, zL],
          [xfA, ya, zL],
          [0.08, 0, -0.996], TRIM_MATTE, 0,
        )
        addFlatQuad(
          [xfA, ya, zR],
          [xfB, yb, zR],
          [xbB, yb, zR],
          [xbA, ya, zR],
          [0.08, 0, 0.996], TRIM_MATTE, 0,
        )
      }
    }
  }

  // ── 4. Deep recessed dark horizontal radiator / active-shutter backing plate ──
  const nu = 6
  const nv = 3
  const dzSpan = spec.outerZ - 0.55
  const yBackLo = spec.yBot + 0.28
  const yBackHi = spec.yTop - 0.28
  const backBase = vertices.length
  for (let j = 0; j <= nv; j++) {
    const y = yBackLo + (yBackHi - yBackLo) * (j / nv)
    for (let i = 0; i <= nu; i++) {
      const dzSigned = -dzSpan + (2 * dzSpan) * (i / nu)
      const x = grilleNoseX(spec, y, Math.abs(dzSigned)) - spec.backDepth
      const uv = [0.02 + 0.96 * (i / nu), 0.02 + 0.96 * (j / nv)]
      addVert([x, y, mid + dzSigned], grilleNoseNormal(spec, dzSigned), TRIM_MATTE, HERO_SUBROLES.TRIM_MATTE.GRILLE_INTAKE, uv)
    }
  }
  const cols = nu + 1
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = backBase + j * cols + i
      const b = backBase + (j + 1) * cols + i
      const c = backBase + (j + 1) * cols + i + 1
      const d = backBase + j * cols + i + 1
      // In (+y, +z), cross(b - a, c - a) points +x (front-facing).
      triangles.push(
        { ids: [a, b, c], layer: TRIM_MATTE, sub: HERO_SUBROLES.TRIM_MATTE.GRILLE_INTAKE, part },
        { ids: [a, c, d], layer: TRIM_MATTE, sub: HERO_SUBROLES.TRIM_MATTE.GRILLE_INTAKE, part },
      )
    }
  }

  return { vertices, triangles }
}
