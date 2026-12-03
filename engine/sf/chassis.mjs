// Procedural mechanical interior & breakaway panel zone geometry for SF cars (#584).
//
// Fills the shut interior air behind a car's exterior voxel skin (`outsideAir` from page/car-sculpt.ts)
// with structural steel frame rails, front/rear crash beams, strut towers, firewall, steel A/B/C pillar cores,
// and powertrain-specific hardware (combustion engine/valve cover/intake/radiator OR electric frunk tub,
// front inverter/heat pump, orange HV cables, and flat structural skateboard battery pack).
//
// Invariants enforced on every cell written:
//   1. Strictly shut interior air: `!outsideKinds[i] && !air[i]` (zero edits to exterior skin or outside air).
//   2. Strictly >= 2 cells away from every `MAT_GLASS` cell (Chebyshev & Euclidean distance >= 2).
//   3. Passenger cabin footwell, seat, dash, and console envelope left completely clear so `sf/cabin.mjs`
//      clips zero interior geometry.
//
// Also exports `panelBoxesOf(size, per, wells)` using the exact normalized zone fractions of Rust
// `engine/core/src/bodies/living.rs` `panel_local_box` so fine-grid breakaway panel clipping aligns
// cell-for-cell with the solver's coarse 10 cm panels.

import { outsideAir } from '../page/car-sculpt.ts'

const PLASTER = 9
const GLASS = 11
const STEEL = 12
const ROOFING = 14

const k = (material, colour) => material | (colour << 8)
/** Grey palette step: 0 white .. 14 black (matches kinds.rs `grey`). */
const grey = (step) => 1 + Math.max(0, Math.min(14, step))
/** Hue (0 red, 2 orange, 4 yellow, 16 blue) and tone (0 palest .. 6 dark, 4 vivid). */
const hue = (h, tone) => 16 + (h % 24) * 10 + (tone % 10)

export const CHASSIS_KINDS = {
  // Structural steel chassis & safety cell (bright metallic steel contrasts cleanly against dark tyres/asphalt)
  frameRail: k(STEEL, grey(5)),
  crashBeam: k(STEEL, grey(2)),
  strutTower: k(STEEL, grey(3)),
  firewall: k(STEEL, grey(3)),
  pillarCore: k(STEEL, grey(6)),
  // Combustion powertrain
  engineBlock: k(STEEL, grey(3)),
  cylinderHead: k(STEEL, grey(1)),
  sump: k(STEEL, grey(7)),
  cylinderBore: k(STEEL, grey(7)),
  piston: k(STEEL, grey(0)),
  valveCover: k(PLASTER, hue(0, 4)),
  valveRib: k(STEEL, grey(0)),
  intake: k(STEEL, grey(1)),
  exhaust: k(STEEL, hue(2, 4)),
  pulley: k(STEEL, grey(0)),
  belt: k(ROOFING, grey(12)),
  coolantHose: k(PLASTER, hue(15, 4)),
  coilSpring: k(PLASTER, hue(0, 4)),
  battery: k(PLASTER, hue(14, 5)),
  radiatorFin: k(STEEL, grey(1)),
  radiatorTank: k(STEEL, grey(7)),
  // Electric powertrain
  frunkTub: k(ROOFING, grey(11)),
  inverter: k(STEEL, grey(2)),
  hvCable: k(PLASTER, hue(2, 4)),
  batteryCase: k(STEEL, grey(7)),
  batteryCell: k(STEEL, grey(5)),
}

/** Breakaway panel names matching Rust `Live::detached_panels` bits 0..5. */
export const PANEL_NAMES = ['frontBumper', 'rearBumper', 'hood', 'trunk', 'doorL', 'doorR']

/**
 * Normalized breakaway panel zones `[s0, s1, y0, y1, w0, w1]` (`s`: 0=rear..1=front, `y`: 0=bottom..1=top,
 * `w`: 0=left..1=right). Must stay identical to `PANEL_ZONES` in `engine/core/src/bodies/living.rs`.
 */
export const PANEL_ZONES = [
  [0.88, 1.00, 0.10, 0.48, 0.04, 0.96], // 0: frontBumper
  [0.00, 0.12, 0.10, 0.50, 0.04, 0.96], // 1: rearBumper
  [0.72, 0.92, 0.42, 0.68, 0.10, 0.90], // 2: hood (strictly ahead of windshield cowl)
  [0.06, 0.24, 0.44, 0.74, 0.10, 0.90], // 3: trunk
  [0.29, 0.69, 0.14, 0.66, 0.00, 0.18], // 4: doorL
  [0.29, 0.69, 0.14, 0.66, 0.82, 1.00], // 5: doorR
]

function span(n, f0, f1) {
  if (n <= 0) return [0, 0]
  const a = Math.min(n - 1, Math.max(0, Math.floor(n * f0)))
  const b = Math.min(n, Math.max(a + 1, Math.ceil(n * f1)))
  return [a, b]
}

/**
 * Computes the 6 fine-grid breakaway panel bounding boxes aligned with Rust `panel_local_box` (front = +x).
 * `size`: fine grid `[w, h, d]`; `per`: fine cells per 10 cm coarse cell (default 4);
 * `wells`: optional wheel well array `[{ x, y, r }, ...]` in fine grid coordinates.
 */
export function panelBoxesOf(size, per = 4, wells = null) {
  const [w, h, d] = size
  const p = Math.max(1, Math.round(per || 4))
  const cw = Math.max(1, Math.ceil(w / p))
  const ch = Math.max(1, Math.ceil(h / p))
  const cd = Math.max(1, Math.ceil(d / p))

  let rearArchEnd = null
  let frontArchStart = null
  if (Array.isArray(wells) && wells.length >= 2) {
    const sorted = [...wells].filter((wl) => wl && Number.isFinite(wl.x)).sort((a, b) => a.x - b.x)
    if (sorted.length >= 2) {
      const rw = sorted[0], fw = sorted[sorted.length - 1]
      const rr = Number.isFinite(rw.r) ? rw.r : h * 0.22
      const fr = Number.isFinite(fw.r) ? fw.r : h * 0.22
      rearArchEnd = Math.ceil(rw.x + rr)
      frontArchStart = Math.floor(fw.x - fr)
    }
  }

  return PANEL_ZONES.map((zone, id) => {
    const [s0, s1, y0, y1, w0, w1] = zone
    const [cx0, cx1] = span(cw, s0, s1)
    const [cy0, cy1] = span(ch, y0, y1)
    const [cz0, cz1] = span(cd, w0, w1)
    let x0 = Math.min(w - 1, cx0 * p)
    let x1 = Math.min(w, Math.max(x0 + 1, cx1 * p))
    const yLo = Math.min(h - 1, cy0 * p)
    const yHi = Math.min(h, Math.max(yLo + 1, cy1 * p))
    const zLo = Math.min(d - 1, cz0 * p)
    const zHi = Math.min(d, Math.max(zLo + 1, cz1 * p))
    // Keep doors clear of unusually wide wheel arches when wells are provided, without collapsing the box.
    if ((id === 4 || id === 5) && rearArchEnd !== null && frontArchStart !== null && frontArchStart - rearArchEnd >= 4 * p) {
      x0 = Math.max(x0, rearArchEnd)
      x1 = Math.min(x1, frontArchStart)
      if (x1 <= x0) {
        x0 = Math.min(w - 1, cx0 * p)
        x1 = Math.min(w, Math.max(x0 + 1, cx1 * p))
      }
    }
    return {
      id,
      name: PANEL_NAMES[id],
      lo: [x0, yLo, zLo],
      hi: [x1, yHi, zHi],
      coarseLo: [cx0, cy0, cz0],
      coarseHi: [cx1, cy1, cz1],
    }
  })
}

/**
 * Builds the procedural mechanical interior inside a hollow car exterior shell (`outsideKinds`, `[w, h, d]`,
 * front = +x, y up, z across).
 *
 * Returns `{ kinds, added, powertrain, parts, firewallX, rearBulkheadX, underbodyTop }`.
 * Never mutates `outsideKinds`.
 */
export function buildMechanicalInterior(outsideKinds, size, { powertrain = 'combustion', wells = null, cabin = null, avoidKind = 0 } = {}) {
  const safeKind = (kind) => {
    if (!avoidKind || kind !== avoidKind || (kind & 15) !== STEEL) return kind
    const pal = (kind >> 8) & 255
    if (pal >= 1 && pal <= 15) {
      const step = pal - 1
      let next = step >= 14 ? step - 1 : step + 1
      if (next === 4) next = step > 4 ? 3 : 5
      return k(STEEL, grey(next))
    }
    return k(ROOFING, grey(10))
  }
  const [w, h, d] = size
  const n = w * h * d
  const out = new Uint16Array(n)
  for (let i = 0; i < n; i++) out[i] = outsideKinds[i]

  // 1. Identify shut interior air cells via 6-connected flood from box boundary.
  const air = outsideAir(outsideKinds, size)

  // 2. Mark every cell within Chebyshev distance <= 1 of ANY MAT_GLASS cell.
  //    For integer grid points, Chebyshev dist <= 1 is identical to Euclidean dist < 2.0,
  //    so blocking this mask guarantees every written cell stays >= 2 cells from every MAT_GLASS cell.
  const nearGlass = new Uint8Array(n)
  const strideY = w * d
  let footX = -1
  let footY = h
  let rearGlassX = w
  let glassMinY = h
  const midZ0 = Math.floor(d * 0.28)
  const midZ1 = Math.ceil(d * 0.72)

  for (let y = 0; y < h; y++) {
    const yOff = y * strideY
    for (let z = 0; z < d; z++) {
      const row = yOff + z * w
      for (let x = 0; x < w; x++) {
        const k0 = outsideKinds[row + x]
        if ((k0 & 15) !== GLASS) continue
        if (y >= Math.floor(h * 0.40) && y < glassMinY) glassMinY = y
        if (z >= midZ0 && z <= midZ1 && y >= Math.floor(h * 0.35)) {
          if (x > footX || (x === footX && y < footY)) {
            if (x > footX) footY = h
            footX = x
            footY = Math.min(footY, y)
          }
          if (x < rearGlassX) rearGlassX = x
        }
        const x0 = Math.max(0, x - 1), x1 = Math.min(w - 1, x + 1)
        const y0 = Math.max(0, y - 1), y1 = Math.min(h - 1, y + 1)
        const z0 = Math.max(0, z - 1), z1 = Math.min(d - 1, z + 1)
        for (let yy = y0; yy <= y1; yy++) {
          const yyOff = yy * strideY
          for (let zz = z0; zz <= z1; zz++) {
            const r = yyOff + zz * w
            for (let xx = x0; xx <= x1; xx++) {
              nearGlass[r + xx] = 1
            }
          }
        }
      }
    }
  }

  // 3. Measure shut interior extents so geometry adapts cleanly to coupes, saloons, and SUVs.
  //    Measure the main chassis floor in the central floor band (x in [0.25w, 0.75w], z in [0.25d, 0.75d])
  //    and main body width below the mirror/belt height so stray air pockets inside splitters, tyres,
  //    or wing mirrors never skew frame rail or battery heights.
  let intX0 = w, intX1 = 0, intY0 = h, intY1 = 0, intZ0 = d, intZ1 = 0
  let floorY0 = h
  let bodyZ0 = d, bodyZ1 = 0
  const floorBandX0 = Math.floor(w * 0.25), floorBandX1 = Math.ceil(w * 0.75)
  const floorBandZ0 = Math.floor(d * 0.25), floorBandZ1 = Math.ceil(d * 0.75)
  const mirrorCutY = Math.floor(h * 0.52)
  for (let y = 0; y < h; y++) {
    const yOff = y * strideY
    for (let z = 0; z < d; z++) {
      const row = yOff + z * w
      for (let x = 0; x < w; x++) {
        const i = row + x
        if (!outsideKinds[i] && !air[i]) {
          if (x < intX0) intX0 = x
          if (x > intX1) intX1 = x
          if (y < intY0) intY0 = y
          if (y > intY1) intY1 = y
          if (z < intZ0) intZ0 = z
          if (z > intZ1) intZ1 = z
          if (x >= floorBandX0 && x <= floorBandX1 && z >= floorBandZ0 && z <= floorBandZ1) {
            if (y < floorY0) floorY0 = y
          }
          if (y <= mirrorCutY && x >= floorBandX0 && x <= floorBandX1) {
            if (z < bodyZ0) bodyZ0 = z
            if (z > bodyZ1) bodyZ1 = z
          }
        }
      }
    }
  }
  if (floorY0 < h) intY0 = floorY0
  if (bodyZ0 < bodyZ1) {
    intZ0 = bodyZ0
    intZ1 = bodyZ1
  }
  const parts = {
    rails: 0,
    crashBeams: 0,
    strutTowers: 0,
    firewall: 0,
    pillars: 0,
    engine: 0,
    valveCover: 0,
    intake: 0,
    radiator: 0,
    frunk: 0,
    inverter: 0,
    hvCables: 0,
    battery: 0,
  }
  if (intX0 >= intX1 || intY0 >= intY1 || intZ0 >= intZ1) {
    return { kinds: out, added: 0, powertrain, parts, firewallX: 0, rearBulkheadX: 0, underbodyTop: 0 }
  }

  // Wheel well anchors (fine-grid coords).
  let rearW = { x: w * 0.21, y: h * 0.26, r: Math.max(4, h * 0.24) }
  let frontW = { x: w * 0.79, y: h * 0.26, r: Math.max(4, h * 0.24) }
  if (Array.isArray(wells) && wells.length >= 2) {
    const sorted = [...wells].filter((wl) => wl && Number.isFinite(wl.x)).sort((a, b) => a.x - b.x)
    if (sorted.length >= 2) {
      rearW = {
        x: sorted[0].x,
        y: Number.isFinite(sorted[0].y) ? sorted[0].y : h * 0.26,
        r: Number.isFinite(sorted[0].r) ? sorted[0].r : Math.max(4, h * 0.24),
      }
      frontW = {
        x: sorted[sorted.length - 1].x,
        y: Number.isFinite(sorted[sorted.length - 1].y) ? sorted[sorted.length - 1].y : h * 0.26,
        r: Number.isFinite(sorted[sorted.length - 1].r) ? sorted[sorted.length - 1].r : Math.max(4, h * 0.24),
      }
    }
  }

  // Structural partition lines:
  // - firewallX: strictly ahead of the windscreen foot so the dash, steering column & pedal box stay 100% clear.
  const defaultFootX = Math.round(w * 0.63)
  const resolvedFootX = footX >= 0 ? footX : defaultFootX
  const firewallX = Math.max(
    Math.round(w * 0.60),
    Math.min(Math.round(frontW.x - frontW.r * 0.35), resolvedFootX + 2),
  )
  // - rearBulkheadX: strictly behind the rear bench backrest.
  const defaultRearX = Math.round(w * 0.24)
  const rearBulkheadX = Math.max(
    intX0 + 6,
    Math.min(defaultRearX, Math.round(rearW.x + rearW.r * 0.45)),
  )
  // - underbodyTop: structural underbody floor / skateboard pan, strictly below passenger footwell floor.
  const floorSpan = Math.max(2, Math.min(4, Math.round(h * 0.065)))
  const underbodyTop = Math.min(intY0 + floorSpan - 1, Math.max(intY0 + 1, Math.floor(h * 0.24)))
  const beltY = glassMinY < h ? Math.max(underbodyTop + 4, glassMinY - 1) : Math.round(h * 0.56)

  // Passenger cabin keep-out box: leaves footwell, seats, dash, console, and door-card air completely clear.
  const midZ = (d - 1) * 0.5
  let cabKeepX0 = rearBulkheadX + 1
  let cabKeepX1 = firewallX - 1
  let cabKeepY0 = underbodyTop + 1
  let cabKeepY1 = h - 1
  let cabKeepZ0 = Math.max(intZ0 + 2, Math.round(d * 0.14))
  let cabKeepZ1 = Math.min(intZ1 - 2, Math.round(d * 0.86))

  // Honor explicit cabin keep-out bounds or seat/eye coordinates when supplied.
  if (cabin && typeof cabin === 'object') {
    if (Number.isFinite(cabin.x0)) cabKeepX0 = Math.min(cabKeepX0, Math.floor(cabin.x0))
    if (Number.isFinite(cabin.x1)) cabKeepX1 = Math.max(cabKeepX1, Math.ceil(cabin.x1))
    if (Number.isFinite(cabin.y0)) cabKeepY0 = Math.min(cabKeepY0, Math.floor(cabin.y0))
    if (Number.isFinite(cabin.y1)) cabKeepY1 = Math.max(cabKeepY1, Math.ceil(cabin.y1))
    if (Number.isFinite(cabin.z0)) cabKeepZ0 = Math.min(cabKeepZ0, Math.floor(cabin.z0))
    if (Number.isFinite(cabin.z1)) cabKeepZ1 = Math.max(cabKeepZ1, Math.ceil(cabin.z1))
    if (Array.isArray(cabin.seats) && cabin.seats.length && Number.isFinite(cabin.per)) {
      const per = cabin.per
      const low = cabin.low ?? [0, 0, 0]
      for (const s of cabin.seats) {
        const syFine = Math.floor((s[1] - 1.8 - low[1]) * per)
        cabKeepY0 = Math.min(cabKeepY0, Math.max(underbodyTop + 1, syFine))
      }
    }
  }

  const inCabinKeepOut = (x, y, z) =>
    x >= cabKeepX0 && x <= cabKeepX1 &&
    y >= cabKeepY0 && y <= cabKeepY1 &&
    z >= cabKeepZ0 && z <= cabKeepZ1

  // Helper: write a single cell ONLY if it is shut interior air, >= 2 cells from glass,
  // and outside the passenger cabin keep-out (unless `allowCabinMargin` is false/pillar core).
  let added = 0
  const setCell = (x, y, z, kind, bucket, checkCabin = true) => {
    if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return false
    const i = x + w * (z + d * y)
    if (outsideKinds[i] || air[i] || nearGlass[i]) return false
    if (checkCabin && inCabinKeepOut(x, y, z)) return false
    if (out[i] === 0) added++
    out[i] = safeKind(kind)
    parts[bucket]++
    return true
  }

  const fillBox = (x0, x1, y0, y1, z0, z1, kind, bucket, checkCabin = true) => {
    const xa = Math.max(0, Math.floor(x0)), xb = Math.min(w - 1, Math.floor(x1))
    const ya = Math.max(0, Math.floor(y0)), yb = Math.min(h - 1, Math.floor(y1))
    const za = Math.max(0, Math.floor(z0)), zb = Math.min(d - 1, Math.floor(z1))
    for (let y = ya; y <= yb; y++) {
      for (let z = za; z <= zb; z++) {
        for (let x = xa; x <= xb; x++) {
          setCell(x, y, z, kind, bucket, checkCabin)
        }
      }
    }
  }

  // ── 4. Twin longitudinal MAT_STEEL frame rails (underbody, inboard of wheel wells) ──
  const railSpanZ = Math.max(2, Math.round(d * 0.055))
  const railOffZ = Math.round(d * 0.24)
  const railLZ0 = Math.max(intZ0 + 1, Math.round(midZ - railOffZ - railSpanZ * 0.5))
  const railLZ1 = railLZ0 + railSpanZ - 1
  const railRZ1 = Math.min(intZ1 - 1, Math.round(midZ + railOffZ + railSpanZ * 0.5))
  const railRZ0 = railRZ1 - railSpanZ + 1
  const railY0 = intY0
  const railY1 = Math.min(underbodyTop, intY0 + Math.max(2, Math.round(h * 0.06)))
  const railX0 = intX0 + 2
  const railX1 = intX1 - 2

  fillBox(railX0, railX1, railY0, railY1, railLZ0, railLZ1, CHASSIS_KINDS.frameRail, 'rails')
  fillBox(railX0, railX1, railY0, railY1, railRZ0, railRZ1, CHASSIS_KINDS.frameRail, 'rails')

  // Transverse underbody crossmembers tying the twin rails together.
  for (const cx of [Math.round(rearW.x), Math.round(w * 0.45), firewallX, Math.round(frontW.x)]) {
    fillBox(cx - 1, cx + 1, railY0, railY1, railLZ1 + 1, railRZ0 - 1, CHASSIS_KINDS.frameRail, 'rails')
  }

  // ── 5. Front & rear crash beams ──
  const frontBeamX1 = intX1 - 1
  const frontBeamX0 = Math.max(firewallX + 6, frontBeamX1 - Math.max(2, Math.round(w * 0.022)))
  const rearBeamX0 = intX0 + 1
  const rearBeamX1 = Math.min(rearBulkheadX - 2, rearBeamX0 + Math.max(2, Math.round(w * 0.022)))
  const beamY0 = Math.max(intY0 + 1, Math.round(h * 0.18))
  const beamY1 = Math.min(beltY - 2, Math.max(beamY0 + 2, Math.round(h * 0.34)))
  const beamZ0 = Math.max(intZ0 + 2, railLZ0 - 3)
  const beamZ1 = Math.min(intZ1 - 2, railRZ1 + 3)

  fillBox(frontBeamX0, frontBeamX1, beamY0, beamY1, beamZ0, beamZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
  fillBox(rearBeamX0, rearBeamX1, beamY0, beamY1, beamZ0, beamZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
  // Crush cans connecting frame rail tips to front & rear crash beams.
  fillBox(frontBeamX0 - 4, frontBeamX0, railY0, beamY1, railLZ0, railLZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
  fillBox(frontBeamX0 - 4, frontBeamX0, railY0, beamY1, railRZ0, railRZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
  fillBox(rearBeamX1, rearBeamX1 + 4, railY0, beamY1, railLZ0, railLZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
  fillBox(rearBeamX1, rearBeamX1 + 4, railY0, beamY1, railRZ0, railRZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')

  // ── 6. Front & rear MacPherson strut towers ──
  const buildStrutTower = (cx, sideSign, topY) => {
    const cz = sideSign < 0 ? Math.max(intZ0 + 3, railLZ0) : Math.min(intZ1 - 3, railRZ1)
    const r = Math.max(2.2, Math.min(4.2, w * 0.022))
    const r2 = r * r
    const yStart = railY0
    const yEnd = Math.min(h - 3, Math.round(topY))
    for (let y = yStart; y <= yEnd; y++) {
      // Taper slightly toward top mount dome.
      const t = (y - yStart) / Math.max(1, yEnd - yStart)
      const rad = r * (1.0 - 0.22 * t)
      const rad2 = rad * rad
      for (let z = Math.floor(cz - r); z <= Math.ceil(cz + r); z++) {
        for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
          const dx = x - cx, dz = z - cz, d2 = dx * dx + dz * dz
          if (d2 <= rad2) {
            let kind = CHASSIS_KINDS.strutTower
            if (y >= yEnd - 1) kind = CHASSIS_KINDS.intake
            else if (d2 <= Math.max(0.5, rad2 * 0.24)) kind = CHASSIS_KINDS.valveCover
            else if (y >= yStart + 2 && y <= yEnd - 3 && (y & 1) === 0) kind = CHASSIS_KINDS.coilSpring
            setCell(x, y, z, kind, 'strutTowers')
          }
        }
      }
    }
    // Suppress unused r2 warning conceptually; r2 bounds the search box.
    void r2
  }
  const frontTowerTop = Math.min(beltY, Math.round(h * 0.59))
  const rearTowerTop = Math.min(beltY - 1, Math.round(h * 0.52))
  buildStrutTower(frontW.x, -1, frontTowerTop)
  buildStrutTower(frontW.x, 1, frontTowerTop)
  buildStrutTower(rearW.x, -1, rearTowerTop)
  buildStrutTower(rearW.x, 1, rearTowerTop)

  // Upper aluminum strut-tower brace bar between the front strut domes.
  const braceZ0 = Math.max(intZ0 + 3, railLZ0)
  const braceZ1 = Math.min(intZ1 - 3, railRZ1)
  const braceX = Math.round(frontW.x)
  fillBox(
    braceX - 1,
    braceX + 1,
    Math.max(railY0 + 2, frontTowerTop - 2),
    frontTowerTop,
    braceZ0,
    braceZ1,
    CHASSIS_KINDS.intake,
    'strutTowers',
  )

  // Front & rear steel half-shaft drive axles and lower A-arm control arms / steering knuckles
  // bridging frame rails out toward the wheel wells.
  const buildAxleSuspension = (wAnchor) => {
    const ax = Math.round(wAnchor.x)
    const ay = Math.max(railY0, Math.min(beltY - 2, Math.round(wAnchor.y)))
    fillBox(ax - 1, ax + 1, Math.max(railY0, ay - 1), ay + 1, intZ0 + 1, intZ1 - 1, CHASSIS_KINDS.crashBeam, 'strutTowers')
    const armY0 = railY0
    const armY1 = Math.max(railY0 + 1, Math.min(beltY - 2, Math.max(railY1 + 1, ay)))
    for (const [zStart, zEnd, innerZ, outerZ] of [
      [intZ0 + 1, railLZ0, railLZ0, intZ0 + 1],
      [railRZ1, intZ1 - 1, railRZ1, intZ1 - 1],
    ]) {
      if (zEnd <= zStart) continue
      const knuckleZ0 = outerZ === zStart ? zStart : Math.max(zStart, outerZ - 2)
      const knuckleZ1 = outerZ === zStart ? Math.min(zEnd, outerZ + 2) : zEnd
      fillBox(ax - 1, ax + 1, Math.max(armY0, ay - 1), ay + 1, knuckleZ0, knuckleZ1, CHASSIS_KINDS.crashBeam, 'strutTowers')
      const span = Math.max(1, Math.abs(outerZ - innerZ))
      for (let z = zStart; z <= zEnd; z++) {
        const t = Math.abs(z - innerZ) / span
        const legOff = Math.round(3 * (1 - t))
        const legY = Math.round(armY0 + (ay - armY0) * t)
        fillBox(ax - legOff - 1, ax - legOff, Math.max(railY0, legY - 1), Math.min(armY1, legY + 1), z, z, CHASSIS_KINDS.strutTower, 'strutTowers')
        fillBox(ax + legOff, ax + legOff + 1, Math.max(railY0, legY - 1), Math.min(armY1, legY + 1), z, z, CHASSIS_KINDS.strutTower, 'strutTowers')
      }
    }
  }
  buildAxleSuspension(frontW)
  buildAxleSuspension(rearW)

  // ── 7. Firewall bulkhead ahead of the windscreen foot ──
  const fwY0 = railY0
  const fwY1 = Math.min(beltY, Math.round(h * 0.60))
  fillBox(firewallX, firewallX + 1, fwY0, fwY1, intZ0 + 2, intZ1 - 2, CHASSIS_KINDS.firewall, 'firewall')

  // ── 8. Steel A / B / C pillar structural cores (outer safety-cell pillars, >= 2 cells from glass) ──
  // Placed inside the outer pillar skins outside the passenger cabin keep-out envelope.
  const bPillarX = Math.round(w * 0.42)
  const cPillarX = Math.max(intX0 + 4, Math.min(rearBulkheadX, rearGlassX < w ? rearGlassX - 2 : Math.round(w * 0.18)))
  const aPillarBaseX = firewallX
  const pillarTopY = Math.max(beltY + 4, intY1 - 1)
  for (const sideSign of [-1, 1]) {
    // Scan each (x, y) around A, B, C pillar tracks and fill the outermost 2 shut-interior cells
    // directly backing the opaque steel pillar shell.
    const placePillarSlice = (xCenter, halfW, yLo, yHi, rakePerY = 0) => {
      for (let y = yLo; y <= yHi; y++) {
        const cx = Math.round(xCenter + (y - yLo) * rakePerY)
        for (let x = cx - halfW; x <= cx + halfW; x++) {
          if (x < 0 || x >= w) continue
          let placed = 0
          const zStart = sideSign < 0 ? 0 : d - 1
          const zStep = sideSign < 0 ? 1 : -1
          for (let z = zStart; z >= 0 && z < d && placed < 2; z += zStep) {
            const i = x + w * (z + d * y)
            if (!outsideKinds[i] && !air[i]) {
              if (!nearGlass[i] && !inCabinKeepOut(x, y, z)) {
                if (setCell(x, y, z, CHASSIS_KINDS.pillarCore, 'pillars', true)) placed++
              } else {
                break
              }
            }
          }
        }
      }
    }
    // A-pillar: rises from firewall hinge pillar up the raked windscreen frame.
    placePillarSlice(aPillarBaseX, 2, railY1, pillarTopY, -0.45)
    // B-pillar: vertical structural center post between front and rear side doors.
    placePillarSlice(bPillarX, 2, railY1, pillarTopY, -0.05)
    // C-pillar: rear sail-panel structural pillar rising behind the rear quarter window.
    placePillarSlice(cPillarX, 3, railY1, pillarTopY, 0.35)
  }

  // ── 9. Powertrain-specific front & underbody hardware ──
  const bayX0 = firewallX + 3
  const bayX1 = frontBeamX0 - 2
  const innerZ0 = railLZ1 + 1
  const innerZ1 = railRZ0 - 1

  if (powertrain === 'electric') {
    // 9a. Flat structural skateboard battery pack between rear & front axles inside the underbody pan.
    const batX0 = Math.max(rearBulkheadX, Math.round(rearW.x + rearW.r * 0.55))
    const batX1 = Math.min(firewallX - 1, Math.round(frontW.x - frontW.r * 0.55))
    const batY0 = railY0
    const batY1 = underbodyTop
    for (let y = batY0; y <= batY1; y++) {
      for (let z = innerZ0; z <= innerZ1; z++) {
        for (let x = batX0; x <= batX1; x++) {
          const isRib = (x - batX0) % 6 === 0 || Math.abs(z - midZ) < 1.2 || y === batY0
          const kind = isRib ? CHASSIS_KINDS.batteryCase : CHASSIS_KINDS.batteryCell
          setCell(x, y, z, kind, 'battery')
        }
      }
    }

    // 9b. Front aluminum inverter / heat pump mounted low between the front rails.
    const invX0 = Math.max(bayX0 + 1, Math.round(bayX0 + (bayX1 - bayX0) * 0.12))
    const invX1 = Math.min(bayX1 - 2, Math.round(bayX0 + (bayX1 - bayX0) * 0.58))
    const invY0 = railY0 + 1
    const invY1 = Math.min(beltY - 5, invY0 + Math.max(3, Math.round(h * 0.11)))
    const invHalfZ = Math.max(3, Math.floor((innerZ1 - innerZ0) * 0.34))
    fillBox(invX0, invX1, invY0, invY1, Math.round(midZ - invHalfZ), Math.round(midZ + invHalfZ), CHASSIS_KINDS.inverter, 'inverter')

    // 9c. Vivid safety-orange HV cables routing from the front inverter through the firewall into the battery pack.
    const hvY = Math.min(underbodyTop, railY1)
    const hvZLeft = Math.max(innerZ0 + 1, Math.round(midZ - 3))
    const hvZRight = Math.min(innerZ1 - 1, Math.round(midZ + 3))
    // Longitudinal runs from battery pack front edge to inverter rear.
    fillBox(batX1 - 2, invX0 + 2, hvY, hvY + 1, hvZLeft, hvZLeft + 1, CHASSIS_KINDS.hvCable, 'hvCables')
    fillBox(batX1 - 2, invX0 + 2, hvY, hvY + 1, hvZRight - 1, hvZRight, CHASSIS_KINDS.hvCable, 'hvCables')
    // Risers into inverter top terminals.
    fillBox(invX0, invX0 + 2, hvY, invY1 + 1, hvZLeft, hvZLeft + 1, CHASSIS_KINDS.hvCable, 'hvCables')
    fillBox(invX0, invX0 + 2, hvY, invY1 + 1, hvZRight - 1, hvZRight, CHASSIS_KINDS.hvCable, 'hvCables')

    // 9d. Molded dark composite frunk tub nested above the front inverter/rails.
    const tubX0 = bayX0 + 1
    const tubX1 = Math.max(tubX0 + 4, bayX1 - 2)
    const tubY0 = Math.min(beltY - 3, invY1 + 1)
    const tubY1 = Math.min(beltY - 1, Math.round(h * 0.50))
    const tubZ0 = Math.max(innerZ0, Math.round(midZ - (innerZ1 - innerZ0) * 0.44))
    const tubZ1 = Math.min(innerZ1, Math.round(midZ + (innerZ1 - innerZ0) * 0.44))
    for (let y = tubY0; y <= tubY1; y++) {
      for (let z = tubZ0; z <= tubZ1; z++) {
        for (let x = tubX0; x <= tubX1; x++) {
          const isFloor = y === tubY0
          const isWall = x === tubX0 || x === tubX1 || z === tubZ0 || z === tubZ1
          if (isFloor || isWall) {
            setCell(x, y, z, CHASSIS_KINDS.frunkTub, 'frunk')
          }
        }
      }
    }
  } else {
    // 9e. Combustion powertrain: full-height finned aluminum radiator core + multi-material sculpted inline-4 block
    // (stepped sump, cylinder bores & bright pistons), twin-cam crimson valve cover, silver intake runners,
    // copper-orange exhaust headers, front pulleys & serpentine belt, silicone coolant hoses, airbox, and 12V battery.
    const radX1 = bayX1
    const radX0 = Math.max(bayX0 + 2, radX1 - 2)
    const radY0 = Math.max(railY0 + 1, Math.round(h * 0.16))
    const radY1 = Math.min(beltY - 1, Math.round(h * 0.55))
    const radZ0 = Math.max(innerZ0, Math.round(midZ - (innerZ1 - innerZ0) * 0.44))
    const radZ1 = Math.min(innerZ1, Math.round(midZ + (innerZ1 - innerZ0) * 0.44))
    for (let y = radY0; y <= radY1; y++) {
      for (let z = radZ0; z <= radZ1; z++) {
        for (let x = radX0; x <= radX1; x++) {
          const isTank = z <= radZ0 + 1 || z >= radZ1 - 1 || y === radY0 || y === radY1
          const kind = isTank || (y & 1) === 0 ? CHASSIS_KINDS.radiatorTank : CHASSIS_KINDS.radiatorFin
          setCell(x, y, z, kind, 'radiator')
        }
      }
    }

    // Sculpted cast-aluminum engine block & cylinder head rising well up toward the hood with bores & gleaming pistons.
    const engX0 = bayX0 + 1
    const engX1 = Math.max(engX0 + 4, radX0 - 3)
    const engY0 = railY0 + 1
    const engY1 = Math.min(beltY - 3, Math.max(engY0 + 12, Math.round(h * 0.51)))
    const engHalfZ = Math.max(3, Math.min(Math.floor((innerZ1 - innerZ0) * 0.30), Math.round(d * 0.14)))
    const engZ0 = Math.round(midZ - engHalfZ)
    const engZ1 = Math.round(midZ + engHalfZ)
    const engSpanX = Math.max(4, engX1 - engX0 + 1)
    for (let y = engY0; y <= engY1; y++) {
      const isSump = y < engY0 + 2
      const isHead = y >= engY1 - 3
      const narrow = isSump ? 1 : 0
      for (let z = engZ0 + narrow; z <= engZ1 - narrow; z++) {
        const dzMid = Math.abs(z - midZ)
        for (let x = engX0; x <= engX1; x++) {
          let kind = isSump ? CHASSIS_KINDS.sump : isHead ? CHASSIS_KINDS.cylinderHead : CHASSIS_KINDS.engineBlock
          if (!isSump && dzMid <= Math.max(2, engHalfZ - 1.4) && y >= engY0 + 4) {
            // 4 inline cylinder bore chambers with gleaming steel piston crowns so vertical cuts show crisp internals!
            const phase = ((x - engX0) * 4) / engSpanX
            const inBore = Math.abs(phase - Math.floor(phase) - 0.5) < 0.43
            if (inBore) {
              kind = isHead ? CHASSIS_KINDS.cylinderBore : (y >= engY1 - 6 && y <= engY1 - 4 ? CHASSIS_KINDS.piston : CHASSIS_KINDS.cylinderBore)
            }
          } else if (!isSump && x === engX1 && y >= engY0 + 2) {
            // Front accessory drive face: crank, water pump, & alternator pulleys linked by a dark serpentine belt.
            const dCrank = Math.hypot(y - (engY0 + 4), z - midZ)
            const dAlt = Math.hypot(y - (engY1 - 2), z - (midZ + Math.max(2, engHalfZ - 1)))
            const dWp = Math.hypot(y - (engY1 - 3), z - (midZ - Math.max(2, engHalfZ - 1)))
            if (dCrank <= 2.3 || dAlt <= 1.8 || dWp <= 1.8) kind = CHASSIS_KINDS.pulley
            else if (dzMid <= Math.max(2.5, engHalfZ - 0.5)) kind = CHASSIS_KINDS.belt
          }
          setCell(x, y, z, kind, 'engine')
        }
      }
    }

    // Twin-cam crimson performance valve cover + bright alloy cam ribs rising cleanly right below the strut brace.
    const vcY0 = engY1 + 1
    const vcY1 = Math.min(beltY, vcY0 + 4)
    const vcZ0 = engZ0 + 1
    const vcZ1 = engZ1 - 1
    for (let y = vcY0; y <= vcY1; y++) {
      for (let z = vcZ0; z <= vcZ1; z++) {
        const dz = Math.abs(z - midZ)
        for (let x = engX0 + 1; x <= engX1 - 1; x++) {
          const camStripe = y >= vcY1 - 1 && dz >= 1.2 && dz <= 2.8
          const ridge = y === vcY1 && dz < 0.9
          const kind = camStripe ? CHASSIS_KINDS.valveRib : ridge ? CHASSIS_KINDS.intake : CHASSIS_KINDS.valveCover
          setCell(x, y, z, kind, 'valveCover')
        }
      }
    }

    // Curved bright aluminum intake plenum & runners (+z side) + warm bronze exhaust header tubes (-z side).
    const intkZ0 = Math.min(innerZ1 - 2, vcZ1 + 1)
    const intkZ1 = Math.min(innerZ1, intkZ0 + 3)
    fillBox(engX0 + 1, engX1 - 1, engY1 - 2, vcY1, intkZ0, intkZ1, CHASSIS_KINDS.intake, 'intake')
    fillBox(engX1, radX0 - 1, engY1, vcY1 - 1, intkZ0, Math.min(innerZ1, intkZ0 + 1), CHASSIS_KINDS.intake, 'intake')
    const exhZ1 = Math.max(innerZ0, vcZ0 - 1)
    const exhZ0 = Math.max(innerZ0, exhZ1 - 3)
    fillBox(engX0 + 1, engX1 - 1, engY1 - 3, engY1 + 1, exhZ0, exhZ1, CHASSIS_KINDS.exhaust, 'intake')

    // Upper blue silicone coolant hoses linking cylinder head into radiator top tank.
    fillBox(engX1, radX0, vcY0, Math.min(beltY, vcY1), exhZ1, Math.round(midZ), CHASSIS_KINDS.coolantHose, 'radiator')

    // Flanking matte black intake airbox (-z wing) & 12V battery (+z wing, with crimson positive terminal cap).
    const auxX0 = Math.min(engX1 + 1, radX0 - 1), auxX1 = Math.max(auxX0, Math.min(radX0 - 1, engX1 + 4))
    if (auxX1 >= bayX0 && radY1 >= engY0 + 2) {
      const boxY1 = Math.min(radY1, engY0 + 7)
      if (railLZ0 > innerZ0 + 2) fillBox(auxX0, auxX1, engY0 + 1, boxY1, innerZ0 + 1, Math.min(vcZ0 - 1, railLZ1), CHASSIS_KINDS.battery, 'intake')
      if (railRZ1 < innerZ1 - 2) {
        fillBox(auxX0, auxX1, engY0 + 1, boxY1, Math.max(vcZ1 + 1, railRZ0), innerZ1 - 1, CHASSIS_KINDS.battery, 'intake')
        fillBox(auxX0 + 1, auxX0 + 2, boxY1, boxY1, Math.max(vcZ1 + 2, railRZ0 + 1), Math.min(innerZ1 - 2, railRZ0 + 2), CHASSIS_KINDS.coilSpring, 'intake')
      }
    }
  }

  return { kinds: out, added, powertrain, parts, firewallX, rearBulkheadX, underbodyTop }
}
