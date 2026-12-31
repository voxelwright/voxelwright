// Procedural mechanical interior & breakaway panel zone geometry for SF cars (#584).
//
// Fills the shut interior air behind a car's exterior voxel skin (`outsideAir` from page/voxel-shell.ts)
// with structural steel frame rails, front/rear crash beams, strut towers, firewall, steel A/B/C pillar cores,
// and powertrain-specific hardware (combustion engine/valve cover/intake/radiator OR electric frunk tub,
// front inverter/heat pump, orange HV cables, and flat structural skateboard battery pack).
//
// Invariants enforced on every cell written:
//   1. Strictly shut interior air: `!outsideKinds[i] && !air[i]` (zero edits to exterior skin or outside air).
//   2. Strictly >= 2 cells away from every `MAT_GLASS` cell (Chebyshev & Euclidean distance >= 2).
//   3. Passenger cabin footwell, seat, dash, and console envelope left completely clear so `sf/cabin.ts`
//      clips zero interior geometry.
//
// Also exports `panelBoxesOf(size, per, wells)` using the exact normalized zone fractions of Rust
// `engine/core/src/bodies/living.rs` `panel_local_box` so fine-grid breakaway panel clipping aligns
// cell-for-cell with the solver's coarse 10 cm panels.

import { outsideAir } from '../page/voxel-shell.ts'
import type { Kinds, Vec3, WheelWell } from './shapes.ts'

const PLASTER = 9
const GLASS = 11
const STEEL = 12
const ROOFING = 14

const k = (material: number, colour: number) => material | (colour << 8)
/** Grey palette step: 0 white .. 14 black (matches kinds.rs `grey`). */
const grey = (step: number) => 1 + Math.max(0, Math.min(14, step))
/** Hue (0 red, 2 orange, 4 yellow, 16 blue) and tone (0 palest .. 6 dark, 4 vivid). */
const hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)

export const CHASSIS_KINDS = {
  // Structural steel chassis & safety cell (realistic stamped galvanized & gunmetal steel clearly readable on cleave)
  // Avoid grey(4) (palette index 5: MAT_STEEL | (5 << 8) is reserved for bake.rs uncolored placeholder check!).
  frameRail: k(STEEL, grey(6)),
  crashBeam: k(STEEL, grey(3)),
  strutTower: k(STEEL, grey(5)),
  firewall: k(STEEL, grey(7)),
  pillarCore: k(STEEL, grey(8)),
  // Combustion powertrain: cast gunmetal block, brushed machined aluminum head/intake/brace,
  // dark magnesium twin-cam valve cover with bright silver fins, heat-tarnished metallic headers,
  // matte black rubber hoses & fan shroud (zero toy red/blue; never grey(4) = 1292).
  engineBlock: k(STEEL, grey(9)),
  engineRib: k(STEEL, grey(6)),
  cylinderHead: k(STEEL, grey(5)),
  sump: k(STEEL, grey(11)),
  cylinderBore: k(STEEL, grey(10)),
  piston: k(STEEL, grey(3)),
  valveCover: k(STEEL, grey(10)),
  valveRib: k(STEEL, grey(3)),
  intake: k(STEEL, grey(3)),
  exhaust: k(STEEL, grey(7)),
  pulley: k(STEEL, grey(3)),
  belt: k(ROOFING, grey(13)),
  coolantHose: k(ROOFING, grey(13)),
  hoseClamp: k(STEEL, grey(3)),
  coolantTank: k(ROOFING, grey(11)),
  coilSpring: k(STEEL, grey(7)),
  battery: k(ROOFING, grey(12)),
  batteryPos: k(STEEL, grey(3)),
  apron: k(STEEL, grey(8)),
  radiatorFin: k(STEEL, grey(5)),
  radiatorTank: k(STEEL, grey(10)),
  // Electric powertrain
  frunkTub: k(ROOFING, grey(12)),
  inverter: k(STEEL, grey(3)),
  hvCable: k(PLASTER, hue(2, 4)),
  batteryCase: k(STEEL, grey(9)),
  batteryCell: k(STEEL, grey(7)),
}

/** Breakaway panel names matching Rust `Live::detached_panels` bits 0..5. */
export const PANEL_NAMES = ['frontBumper', 'rearBumper', 'hood', 'trunk', 'doorL', 'doorR']

/**
 * Normalized breakaway panel zones `[s0, s1, y0, y1, w0, w1]` (`s`: 0=rear..1=front, `y`: 0=bottom..1=top,
 * `w`: 0=left..1=right). Must stay identical to `PANEL_ZONES` in `engine/core/src/bodies/living.rs`.
 */
export const PANEL_ZONES: readonly (readonly [s0: number, s1: number, y0: number, y1: number, w0: number, w1: number])[] = [
  [0.88, 1.00, 0.10, 0.48, 0.04, 0.96], // 0: frontBumper
  [0.00, 0.12, 0.10, 0.50, 0.04, 0.96], // 1: rearBumper
  [0.72, 0.92, 0.42, 0.68, 0.10, 0.90], // 2: hood (strictly ahead of windshield cowl)
  [0.06, 0.24, 0.44, 0.74, 0.10, 0.90], // 3: trunk
  [0.29, 0.69, 0.14, 0.66, 0.00, 0.18], // 4: doorL
  [0.29, 0.69, 0.14, 0.66, 0.82, 1.00], // 5: doorR
]

function span(n: number, f0: number, f1: number): [from: number, to: number] {
  if (n <= 0) return [0, 0]
  const a = Math.min(n - 1, Math.max(0, Math.floor(n * f0)))
  const b = Math.min(n, Math.max(a + 1, Math.ceil(n * f1)))
  return [a, b]
}

/** Where a breakaway panel is, in fine cells and in the solver's coarse ones: `hi` is one past the end. */
export interface PanelBox { id: number; name: string; lo: Vec3; hi: Vec3; coarseLo: Vec3; coarseHi: Vec3 }

/**
 * Computes the 6 fine-grid breakaway panel bounding boxes aligned with Rust `panel_local_box` (front = +x).
 * `size`: fine grid `[w, h, d]`; `per`: fine cells per 10 cm coarse cell (default 4);
 * `wells`: optional wheel well array `[{ x, y, r }, ...]` in fine grid coordinates.
 */
export function panelBoxesOf(size: Readonly<Vec3>, per = 4, wells: readonly WheelWell[] | null = null): PanelBox[] {
  const [w, h, d] = size
  const p = Math.max(1, Math.round(per || 4))
  const cw = Math.max(1, Math.ceil(w / p))
  const ch = Math.max(1, Math.ceil(h / p))
  const cd = Math.max(1, Math.ceil(d / p))

  let rearArchEnd: number | null = null
  let frontArchStart: number | null = null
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

/** The parts whose cells are counted. */
export type ChassisPart =
  | 'rails' | 'crashBeams' | 'strutTowers' | 'firewall' | 'pillars' | 'engine' | 'valveCover' | 'intake' | 'radiator'
  | 'frunk' | 'inverter' | 'hvCables' | 'battery'
/** What of the cabin stays clear: fine cells, and the seats in cells of `per` to one, from `low`. */
export interface CabinKeepOut {
  x0?: number; x1?: number; y0?: number; y1?: number; z0?: number; z1?: number
  seats?: readonly Readonly<Vec3>[]
  per?: number
  low?: Readonly<Vec3>
}
export interface InteriorOptions {
  powertrain?: 'combustion' | 'electric'
  wells?: readonly WheelWell[] | null
  cabin?: CabinKeepOut | null
  /** A kind that no cell may get (the car's paint), or 0. */
  avoidKind?: number
  /** Whether to shape the engine bay finely, and say in `authored` which cells are new. */
  hero?: boolean
}
export interface MechanicalInterior {
  kinds: Kinds
  /** 1 for each cell written here: only of a combustion hero. */
  authored?: Uint8Array<ArrayBuffer>
  added: number
  powertrain: 'combustion' | 'electric'
  parts: Record<ChassisPart, number>
  firewallX: number
  rearBulkheadX: number
  underbodyTop: number
}

/**
 * Builds the procedural mechanical interior inside a hollow car exterior shell (`outsideKinds`, `[w, h, d]`,
 * front = +x, y up, z across).
 *
 * Returns `{ kinds, added, powertrain, parts, firewallX, rearBulkheadX, underbodyTop }`.
 * Never mutates `outsideKinds`.
 */
export function buildMechanicalInterior(outsideKinds: ArrayLike<number>, size: Readonly<Vec3>, { powertrain = 'combustion', wells = null, cabin = null, avoidKind = 0, hero = false }: InteriorOptions = {}): MechanicalInterior {
  const shaped = hero && powertrain === 'combustion'
  const authored = shaped ? new Uint8Array(outsideKinds.length) : null
  const safeKind = (kind: number) => {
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
  const parts: Record<ChassisPart, number> = {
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
    return { kinds: out, ...(authored ? { authored } : {}), added: 0, powertrain, parts, firewallX: 0, rearBulkheadX: 0, underbodyTop: 0 }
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
    if (Number.isFinite(cabin.x0)) cabKeepX0 = Math.min(cabKeepX0, Math.floor(cabin.x0!))
    if (Number.isFinite(cabin.x1)) cabKeepX1 = Math.max(cabKeepX1, Math.ceil(cabin.x1!))
    if (Number.isFinite(cabin.y0)) cabKeepY0 = Math.min(cabKeepY0, Math.floor(cabin.y0!))
    if (Number.isFinite(cabin.y1)) cabKeepY1 = Math.max(cabKeepY1, Math.ceil(cabin.y1!))
    if (Number.isFinite(cabin.z0)) cabKeepZ0 = Math.min(cabKeepZ0, Math.floor(cabin.z0!))
    if (Number.isFinite(cabin.z1)) cabKeepZ1 = Math.max(cabKeepZ1, Math.ceil(cabin.z1!))
    if (Array.isArray(cabin.seats) && cabin.seats.length && Number.isFinite(cabin.per)) {
      const per = cabin.per!
      const low = cabin.low ?? [0, 0, 0]
      for (const s of cabin.seats) {
        const syFine = Math.floor((s[1] - 1.8 - low[1]) * per)
        cabKeepY0 = Math.min(cabKeepY0, Math.max(underbodyTop + 1, syFine))
      }
    }
  }

  const inCabinKeepOut = (x: number, y: number, z: number) =>
    x >= cabKeepX0 && x <= cabKeepX1 &&
    y >= cabKeepY0 && y <= cabKeepY1 &&
    z >= cabKeepZ0 && z <= cabKeepZ1

  // Helper: write a single cell ONLY if it is shut interior air, >= 2 cells from glass,
  // and outside the passenger cabin keep-out (unless `allowCabinMargin` is false/pillar core).
  let added = 0
  const setCell = (x: number, y: number, z: number, kind: number, bucket: ChassisPart, checkCabin = true) => {
    if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return false
    const i = x + w * (z + d * y)
    if (outsideKinds[i] || air[i] || nearGlass[i]) return false
    if (checkCabin && inCabinKeepOut(x, y, z)) return false
    if (out[i] === 0) added++
    out[i] = safeKind(kind)
    if (authored) authored[i] = 1
    parts[bucket]++
    return true
  }

  const fillBox = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, kind: number, bucket: ChassisPart, checkCabin = true) => {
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
  if (shaped) {
    for (const [beamX, towardBay] of [[frontBeamX0, -1], [rearBeamX1, 1]]) {
      for (const [z0, z1] of [[railLZ0, railLZ1], [railRZ0, railRZ1]]) {
        for (let slice = 0; slice <= 6; slice++) {
          const x = beamX + slice * towardBay
          const shoulder = slice < 2 ? 1 : 0
          const top = Math.max(railY1, beamY1 - slice)
          fillBox(x, x, railY0, top, z0 - shoulder, z1 + shoulder, CHASSIS_KINDS.crashBeam, 'crashBeams')
        }
      }
    }
  } else {
    fillBox(frontBeamX0 - 4, frontBeamX0, railY0, beamY1, railLZ0, railLZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
    fillBox(frontBeamX0 - 4, frontBeamX0, railY0, beamY1, railRZ0, railRZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
    fillBox(rearBeamX1, rearBeamX1 + 4, railY0, beamY1, railLZ0, railLZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
    fillBox(rearBeamX1, rearBeamX1 + 4, railY0, beamY1, railRZ0, railRZ1, CHASSIS_KINDS.crashBeam, 'crashBeams')
  }

  // ── 6. Front & rear MacPherson strut towers ──
  const buildStrutTower = (cx: number, sideSign: number, topY: number) => {
    const cz = sideSign < 0 ? Math.max(intZ0 + 3, railLZ0) : Math.min(intZ1 - 3, railRZ1)
    const r = Math.max(2.2, Math.min(4.2, w * 0.022))
    const r2 = r * r
    const yStart = railY0
    const yEnd = Math.min(h - 3, Math.round(topY))
    for (let y = yStart; y <= yEnd; y++) {
      // Taper slightly toward top mount dome.
      const t = (y - yStart) / Math.max(1, yEnd - yStart)
      const dome = shaped ? Math.min(1, Math.sqrt(Math.max(0.22, (yEnd - y + 1) / 4))) : 1
      const rad = r * (1.0 - 0.22 * t) * dome
      const rad2 = rad * rad
      for (let z = Math.floor(cz - r); z <= Math.ceil(cz + r); z++) {
        for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
          const dx = x - cx, dz = z - cz, d2 = dx * dx + dz * dz
          if (d2 <= rad2) {
            let kind = CHASSIS_KINDS.strutTower
            if (y >= yEnd - 1) kind = CHASSIS_KINDS.intake
            else if (d2 <= Math.max(0.5, rad2 * 0.24)) kind = CHASSIS_KINDS.intake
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

  // Front & rear steel half-shaft drive axles, lower A-arm control arms, upright steering knuckles, and MacPherson
  // damper columns bridging the frame rails cleanly out to the wheel hubs so cleaved bays show grounded suspension!
  const buildAxleSuspension = (wAnchor: WheelWell, topY: number) => {
    const ax = Math.round(wAnchor.x)
    const ay = Math.max(railY0, Math.min(beltY - 2, Math.round(wAnchor.y)))
    fillBox(ax - 1, ax + 1, Math.max(railY0, ay - 1), ay + 1, intZ0, intZ1, CHASSIS_KINDS.crashBeam, 'strutTowers')
    const armY0 = railY0
    const armY1 = Math.max(railY0 + 1, Math.min(beltY - 2, Math.max(railY1 + 1, ay)))
    for (const [zStart, zEnd, innerZ, outerZ] of [
      [intZ0, railLZ0, railLZ0, intZ0],
      [railRZ1, intZ1, railRZ1, intZ1],
    ]) {
      if (zEnd <= zStart) continue
      const knuckleZ0 = outerZ === zStart ? zStart : Math.max(zStart, outerZ - 3)
      const knuckleZ1 = outerZ === zStart ? Math.min(zEnd, outerZ + 3) : zEnd
      // Upright cast-steel steering knuckle & vertical damper leg tying wheel hub up into strut tower!
      fillBox(ax - 2, ax + 2, Math.max(armY0, ay - 2), ay + 2, knuckleZ0, knuckleZ1, CHASSIS_KINDS.crashBeam, 'strutTowers')
      fillBox(ax - 1, ax + 1, ay + 1, Math.min(beltY - 1, Math.round(topY)), knuckleZ0, knuckleZ1, CHASSIS_KINDS.coilSpring, 'strutTowers')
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
  buildAxleSuspension(frontW, frontTowerTop)
  buildAxleSuspension(rearW, rearTowerTop)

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
    const placePillarSlice = (xCenter: number, halfW: number, yLo: number, yHi: number, rakePerY = 0) => {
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
    // The hero's smooth cabin returns own the rear aperture above the belt.
    // Keep the stepped load-bearing core beneath the rear glazing.
    placePillarSlice(cPillarX, 3, railY1, hero ? beltY : pillarTopY, 0.35)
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
    // 9e. Combustion powertrain: enclosed stamped inner fender aprons + full-width nose core support & headlight
    // rear buckets (so severed front clips never show asphalt through the kidney grille and cleaved engine bays
    // never show a far-side hollow void!) + sculpted 3D hollow-relief inline-4 engine with protruding pulleys,
    // serpentine belt, alternator, crimson twin-cam valve cover, aluminum intake runners, copper headers, blue hoses,
    // black airbox, and red-terminal 12V battery (#584).
    const apronY0 = railY0 + 1
    const apronY1 = Math.min(beltY - 1, Math.round(h * 0.56))
    // Closed dark stamped inner fender aprons / wheelhouse liners on BOTH flanks + full-floor steel engine-bay
    // subframe cradle & lower splash pan so cleaved engine bays never reveal an open black/asphalt void underneath!
    if (shaped) {
      fillBox(firewallX, frontBeamX1, railY0, railY0 + 1, innerZ0, innerZ1, CHASSIS_KINDS.frameRail, 'rails')
      // Place the outboard return above the measured tire arc and run the inner
      // wall down to the rail. The flange turns toward the dome over the crown.
      const radius = frontW.r + 2
      const axle = Math.round(frontW.x)
      for (const [rail, side] of [[railLZ0, -1], [railRZ1, 1]]) {
        const edge = side < 0 ? intZ0 + 1 : intZ1 - 1
        for (let x = firewallX; x <= frontBeamX1; x++) {
          const offset = x - frontW.x
          const rises = Math.abs(offset) < radius
          const crown = rises ? Math.ceil(frontW.y + Math.sqrt(radius * radius - offset * offset)) : apronY0
          const cap = Math.min(apronY1, Math.max(apronY0 + 2, crown + 1))
          const wall = rail + side * Math.round(2 * Math.max(0, 1 - Math.abs(offset) / radius))
          fillBox(x, x, apronY0, cap, Math.min(rail, wall), Math.max(rail, wall), CHASSIS_KINDS.apron, 'rails')
          if (crown <= apronY1) {
            fillBox(x, x, cap - 1, cap, Math.min(wall, edge), Math.max(wall, edge), CHASSIS_KINDS.apron, 'rails')
            setCell(x, cap + 1, wall, CHASSIS_KINDS.frameRail, 'rails')
          }
          if (x <= axle && x < firewallX + 9) {
            const reach = Math.ceil((9 - (x - firewallX)) / 3)
            fillBox(x, x, apronY0, cap, Math.min(rail, rail - side * reach), Math.max(rail, rail - side * reach), CHASSIS_KINDS.strutTower, 'strutTowers')
          }
        }
      }
    } else {
      fillBox(firewallX, frontBeamX1, apronY0, apronY1, railLZ0, railLZ1, CHASSIS_KINDS.apron, 'rails')
      fillBox(firewallX, frontBeamX1, apronY0, apronY1, railRZ0, railRZ1, CHASSIS_KINDS.apron, 'rails')
      fillBox(firewallX, frontBeamX1, railY0, railY0 + 1, innerZ0, innerZ1, CHASSIS_KINDS.frameRail, 'rails')
      fillBox(firewallX, frontBeamX1 - 2, railY0 + 1, apronY1, intZ0 + 1, railLZ0, CHASSIS_KINDS.apron, 'rails')
      fillBox(firewallX, frontBeamX1 - 2, railY0 + 1, apronY1, railRZ1, intZ1 - 1, CHASSIS_KINDS.apron, 'rails')
    }
    // Solid dark matte rear headlight buckets & front radiator core support flanking the radiator out to both fenders
    // so cleaving behind the front bumper leaves a 100% opaque, solid nose clip with zero asphalt peek-through!
    const coreX1 = Math.min(intX1 - 1, frontBeamX1)
    const coreX0 = Math.max(bayX0 + 4, Math.min(bayX1 - 4, Math.round(bayX0 + (bayX1 - bayX0) * 0.68)))
    const radY0 = Math.max(railY0 + 1, Math.round(h * 0.14))
    const radY1 = Math.min(beltY - 1, Math.round(h * 0.54))
    const radZ0 = Math.max(intZ0 + 1, railLZ0)
    const radZ1 = Math.min(intZ1 - 1, railRZ1)
    // Solid dark headlight rear housings & full-depth lower chin crash-bar backing on left/right/center of nose clip
    // so cleaved front clips have real structural thickness behind the kidney grille and lower bumper valance!
    fillBox(coreX0 + 1, coreX1, Math.round(h * 0.24), radY1, intZ0 + 1, Math.max(intZ0 + 1, radZ0), CHASSIS_KINDS.apron, 'radiator')
    fillBox(coreX0 + 1, coreX1, Math.round(h * 0.24), radY1, Math.min(intZ1 - 1, radZ1), intZ1 - 1, CHASSIS_KINDS.apron, 'radiator')
    fillBox(coreX0, coreX1, railY0, radY0 + 1, beamZ0, beamZ1, CHASSIS_KINDS.firewall, 'crashBeams')
    // Upper radiator core support tie-bar spanning full nose width across top of radiator & headlights
    fillBox(coreX0, coreX1, Math.max(radY0 + 2, radY1 - 2), radY1, intZ0 + 1, intZ1 - 1, CHASSIS_KINDS.radiatorTank, 'radiator')
    const radX1 = bayX1
    const radX0 = Math.max(bayX0 + 3, Math.min(radX1 - 2, coreX0))
    const fanCy = (radY0 + radY1) * 0.5
    const fanR = Math.max(3.5, Math.min((radY1 - radY0) * 0.42, (radZ1 - radZ0) * 0.24))
    for (let y = radY0; y <= radY1; y++) {
      for (let z = radZ0; z <= radZ1; z++) {
        for (let x = radX0; x <= radX1; x++) {
          const isTank = z <= radZ0 + 1 || z >= radZ1 - 1 || y <= radY0 + 1 || y >= radY1 - 1
          // Front layers (x > radX0) stay 100% solid metallic condenser/radiator fin stack (zero sky/road leak!);
          // rear shroud face (x === radX0) carves twin recessed circular electric cooling-fan hubs & blades!
          if (shaped && !isTank && x === radX1 && ((y + (z & 1)) & 1) !== 0) continue
          if (!isTank && x === radX0) {
            const dFanL = Math.hypot(y - fanCy, z - (midZ - fanR * 1.12))
            const dFanR = Math.hypot(y - fanCy, z - (midZ + fanR * 1.12))
            const dFan = Math.min(dFanL, dFanR)
            if (dFan < fanR && dFan > 1.5) {
              const ang = Math.atan2(y - fanCy, z - (dFanL < dFanR ? midZ - fanR * 1.12 : midZ + fanR * 1.12))
              if (Math.sin(ang * 5) < 0.22) continue // recessed dark cavity showing condenser fins behind blades!
              setCell(x, y, z, CHASSIS_KINDS.belt, 'radiator')
              continue
            }
            if (dFan <= 1.5) { setCell(x, y, z, CHASSIS_KINDS.pulley, 'radiator'); continue }
          }
          const kind = isTank ? CHASSIS_KINDS.radiatorTank : ((y & 1) === 0 ? CHASSIS_KINDS.radiatorFin : CHASSIS_KINDS.frameRail)
          setCell(x, y, z, kind, 'radiator')
        }
      }
    }

    // Sculpted ribbed gunmetal engine block & brushed aluminum cylinder head centered in the open engine bay
    // with real dark recessed air gaps between components, machined side cooling fins, protruding front pulley/belt/
    // alternator drive, curved brushed aluminum intake runners, metallic headers, black rubber hoses, and strut brace.
    const engX0 = bayX0 + 1
    const engX1 = Math.max(engX0 + 7, Math.min(radX0 - 6, Math.round(bayX0 + (bayX1 - bayX0) * 0.46)))
    const engY0 = railY0 + 1
    const engY1 = Math.min(beltY - 4, Math.max(engY0 + 10, Math.round(h * 0.46)))
    const engHalfZ = Math.max(3, Math.min(Math.floor((innerZ1 - innerZ0) * 0.21), Math.round(d * 0.095)))
    const engZ0 = Math.round(midZ - engHalfZ)
    const engZ1 = Math.round(midZ + engHalfZ)
    const engSpanX = Math.max(4, engX1 - engX0 + 1)
    for (let y = engY0; y <= engY1; y++) {
      const isSump = y < engY0 + 3
      const isHead = y >= engY1 - 3
      const isHeadSeam = y === engY1 - 4
      const narrow = shaped ? (isSump ? Math.max(1, engY0 + 3 - y) : isHead ? 1 : 0) : isSump ? 1 : 0
      const endInset = shaped && (y === engY0 || y === engY1) ? 1 : 0
      for (let z = engZ0 + narrow; z <= engZ1 - narrow; z++) {
        const dzMid = Math.abs(z - midZ)
        const isFlank = z === engZ0 + narrow || z === engZ1 - narrow
        for (let x = engX0 + endInset; x <= engX1 - endInset; x++) {
          // Carve horizontal crankcase cooling ribs and a recessed head-gasket groove along the outer block flanks
          // so the engine reads as cast machined machinery rather than a flat solid box.
          if (shaped && !isSump && isFlank) {
            if (isHeadSeam) continue
            if (!isHead && ((y - engY0) & 1) === 1 && ((x - engX0) & 1) === 0) continue
          }
          let kind = isSump
            ? CHASSIS_KINDS.sump
            : isHead
              ? CHASSIS_KINDS.cylinderHead
              : (isFlank && ((y - engY0) & 1) === 0 ? CHASSIS_KINDS.engineRib : CHASSIS_KINDS.engineBlock)
          if (!shaped && !isSump && dzMid <= Math.max(2, engHalfZ - 1.3) && y >= engY0 + 4) {
            const phase = ((x - engX0) * 4) / engSpanX
            const inBore = Math.abs(phase - Math.floor(phase) - 0.5) < 0.36
            if (inBore) {
              if (y >= engY1 - 4 && y <= engY1 - 2 && dzMid <= Math.max(1.2, engHalfZ - 2.1)) continue
              if (y >= engY1 - 6 && y <= engY1 - 5) {
                kind = CHASSIS_KINDS.piston
              } else if (y < engY1 - 6 && dzMid > 0.8 && dzMid <= Math.max(1.5, engHalfZ - 1.8)) {
                continue
              } else {
                kind = CHASSIS_KINDS.cylinderBore
              }
            }
          }
          setCell(x, y, z, kind, 'engine')
        }
      }
    }

    if (shaped) {
      for (const mountX of [engX0 + 3, engX1 - 3]) {
        for (const [inner, outer] of [[engZ0 + 2, railLZ1], [engZ1 - 2, railRZ0]]) {
          const span = Math.max(1, Math.abs(inner - outer))
          for (let z = Math.min(inner, outer); z <= Math.max(inner, outer); z++) {
            const y = railY0 + Math.round(4 * Math.abs(z - outer) / span)
            fillBox(mountX - 1, mountX + 1, y, y + 2, z, z, CHASSIS_KINDS.strutTower, 'engine')
          }
        }
      }
    }

    // Protruding 3D front accessory drive (stepped crank, alternator & water-pump pulleys + matte black serpentine belt
    // + ribbed aluminum alternator housing) standing 1-3 cells proud of the front of the engine block with dark air clearance!
    for (let y = engY0 + 2; y <= engY1; y++) {
      for (let z = engZ0 - 2; z <= engZ1 + 2; z++) {
        const dCrank = Math.hypot(y - (engY0 + 4.5), z - midZ)
        const dAlt = Math.hypot(y - (engY1 - 2.0), z - (midZ + Math.max(2.5, engHalfZ + 0.5)))
        const dWp = Math.hypot(y - (engY1 - 3.0), z - (midZ - Math.max(2.0, engHalfZ)))
        if (dCrank <= 2.4 || dAlt <= 1.9 || dWp <= 1.9) {
          setCell(engX1 + 1, y, z, CHASSIS_KINDS.pulley, 'engine')
          if (dCrank <= 1.3 || dAlt <= 1.1 || dWp <= 1.1) setCell(engX1 + 2, y, z, CHASSIS_KINDS.engineRib, 'engine')
        } else if (Math.abs(z - midZ) <= engHalfZ + 0.8 && y >= engY0 + 4 && y <= engY1 - 2) {
          // Thin triangular serpentine belt edges connecting crank to upper pulleys
          const leftBeltZ = midZ - (engHalfZ - 0.3) * ((y - (engY0 + 4)) / Math.max(1, engY1 - engY0 - 6))
          const rightBeltZ = midZ + (engHalfZ + 0.4) * ((y - (engY0 + 4)) / Math.max(1, engY1 - engY0 - 6))
          if (Math.abs(z - leftBeltZ) < 0.85 || Math.abs(z - rightBeltZ) < 0.85) {
            setCell(engX1 + 1, y, z, CHASSIS_KINDS.belt, 'engine')
          }
        }
      }
    }
    // Finned aluminum alternator cylinder tucked beside the front right of the engine block
    const altZ0 = Math.min(innerZ1 - 2, engZ1 + 1)
    const altZ1 = Math.min(innerZ1 - 1, altZ0 + 2)
    fillBox(engX1 - 3, engX1, Math.max(engY0 + 5, engY1 - 4), engY1 - 1, altZ0, altZ1, CHASSIS_KINDS.cylinderHead, 'engine')

    // Sculpted dark charcoal-magnesium twin-cam valve cover with chamfered shoulders, recessed central valley,
    // 4 raised brushed-aluminum ignition coil packs & twin longitudinal machined silver cam ribs (zero toy colors!).
    const vcY0 = engY1 + 1
    const vcY1 = Math.min(beltY, vcY0 + 4)
    const vcZ0 = engZ0
    const vcZ1 = engZ1
    for (let y = vcY0; y <= vcY1; y++) {
      for (let z = vcZ0; z <= vcZ1; z++) {
        const dz = Math.abs(z - midZ)
        for (let x = engX0 + 1; x <= engX1 - 1; x++) {
          const phase = ((x - engX0) * 4) / engSpanX
          const inCoil = Math.abs(phase - Math.floor(phase) - 0.5) < 0.22
          // Central recessed valley between twin cam covers holding 4 raised brushed-silver ignition coil packs!
          if (y >= vcY1 - 1 && dz < 1.2) {
            if (inCoil) setCell(x, y, z, CHASSIS_KINDS.intake, 'valveCover')
            else if (y === vcY1 - 1) setCell(x, y, z, CHASSIS_KINDS.belt, 'valveCover')
            continue
          }
          // Outer bevel taper on top row + longitudinal machined cooling grooves between cam lobes
          if (y === vcY1 && dz > engHalfZ - 0.9) continue
          if (y === vcY1 && Math.abs(dz - 1.45) < 0.4) continue
          const camRib = (y === vcY1 && dz >= 1.8 && dz <= 2.7) || (y === vcY1 - 1 && (x === engX0 + 1 || x === engX1 - 1))
          setCell(x, y, z, camRib ? CHASSIS_KINDS.valveRib : CHASSIS_KINDS.valveCover, 'valveCover')
        }
      }
    }

    // 4 distinct curved satin-aluminum intake manifold runners (+z side) arcing across real dark air gaps
    // into a tubular side plenum with clear open shadows between every runner!
    const plenZ0 = Math.min(innerZ1 - 2, vcZ1 + 5)
    const plenZ1 = Math.min(innerZ1 - 1, plenZ0 + 1)
    fillBox(engX0 + 1, engX1 - 1, engY1 - 1, vcY0 + 1, plenZ0, plenZ1, CHASSIS_KINDS.cylinderHead, 'intake')
    for (let c = 0; c < 4; c++) {
      const rx = Math.round(engX0 + 1.5 + ((c + 0.5) / 4) * (engSpanX - 3))
      for (let z = vcZ1 + 1; z <= plenZ0; z++) {
        const t = (z - vcZ1) / Math.max(1, plenZ0 - vcZ1)
        const arcY = Math.round(vcY0 + 1 + Math.sin(t * Math.PI) * 2.1 - t * 1.1)
        fillBox(rx, rx, arcY, arcY + 1, z, z, CHASSIS_KINDS.intake, 'intake')
      }
    }

    // 4 distinct curved heat-tarnished metallic exhaust header tubes (-z side) sweeping down across air gaps into a lower collector pipe!
    const colZ1 = Math.max(innerZ0 + 1, vcZ0 - 5)
    const colZ0 = Math.max(innerZ0 + 1, colZ1 - 1)
    fillBox(engX0, engX1 - 1, engY0 + 2, engY0 + 4, colZ0, colZ1, CHASSIS_KINDS.exhaust, 'intake')
    for (let c = 0; c < 4; c++) {
      const rx = Math.round(engX0 + 1.5 + ((c + 0.5) / 4) * (engSpanX - 3))
      for (let z = colZ1; z < vcZ0; z++) {
        const t = (vcZ0 - z) / Math.max(1, vcZ0 - colZ1)
        const tubeY = Math.round(engY1 - 1 - t * (engY1 - engY0 - 4))
        fillBox(rx, Math.min(engX1 - 1, rx + 1), tubeY, tubeY + 1, z, z, CHASSIS_KINDS.exhaust, 'intake')
      }
    }

    // Matte black rubber radiator hoses with bright silver hose-clamp bands linking cylinder head forward to radiator top tank
    // (carved cleanly across open dark air space — zero toy blue blocks!).
    const hoseZ = Math.round(midZ - Math.max(2, engHalfZ - 1))
    for (let x = engX1; x <= radX0; x++) {
      const isClamp = x === engX1 + 1 || x === radX0 - 1
      fillBox(x, x, vcY0, Math.min(beltY - 1, vcY0 + 1), hoseZ, hoseZ + 1, isClamp ? CHASSIS_KINDS.hoseClamp : CHASSIS_KINDS.coolantHose, 'radiator')
    }
    const hoseZ2 = Math.round(midZ + Math.max(2, engHalfZ - 1))
    for (let x = engX1; x <= radX0; x++) {
      const isClamp = x === engX1 + 1 || x === radX0 - 1
      fillBox(x, x, engY1 - 2, engY1 - 1, hoseZ2, hoseZ2 + 1, isClamp ? CHASSIS_KINDS.hoseClamp : CHASSIS_KINDS.coolantHose, 'radiator')
    }

    // Matte dark coolant expansion reservoir (+z wing) & matte black 12V battery with metallic terminals (-z wing).
    const airX0 = Math.max(engX0 + 2, engX1 - 3), airX1 = Math.min(radX0 - 2, engX1 + 2)
    if (innerZ1 - plenZ1 >= 2) {
      fillBox(airX0, airX1, engY0 + 4, Math.min(beltY - 2, engY0 + 9), Math.max(plenZ0 + 1, innerZ1 - 5), innerZ1 - 1, CHASSIS_KINDS.coolantTank, 'intake')
      fillBox(airX0 + 1, airX0 + 2, Math.min(beltY - 1, engY0 + 10), Math.min(beltY - 1, engY0 + 10), Math.max(plenZ0 + 2, innerZ1 - 4), Math.max(plenZ0 + 3, innerZ1 - 3), CHASSIS_KINDS.belt, 'intake')
    }
    const batX0 = bayX0 + 1, batX1 = Math.min(engX1 - 1, batX0 + 5)
    if (colZ0 - innerZ0 >= 2) {
      const batY1 = Math.min(beltY - 2, engY0 + 8)
      fillBox(batX0, batX1, engY0 + 2, batY1, innerZ0 + 1, Math.min(colZ0 - 1, innerZ0 + 5), CHASSIS_KINDS.battery, 'intake')
      fillBox(batX0 + 1, batX0 + 2, batY1 + 1, batY1 + 1, innerZ0 + 2, innerZ0 + 3, CHASSIS_KINDS.batteryPos, 'intake')
      fillBox(batX1 - 2, batX1 - 1, batY1 + 1, batY1 + 1, innerZ0 + 2, innerZ0 + 3, CHASSIS_KINDS.intake, 'intake')
    }
  }

  return { kinds: out, ...(authored ? { authored } : {}), added, powertrain, parts, firewallX, rearBulkheadX, underbodyTop }
}
