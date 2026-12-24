// Fine street-facing planes for the fitted shop bays returned by the Bay core.
// They share the sign pass's depth, previous camera, instance buffer and fade.
import { SHOP_WINDOWS, STREET_FRONTS, entranceCorridor, footprintsMeet, type Footprint, type StreetFront } from './storefront-layout.ts'
import { palette } from './palette.ts'
import { HOUSE_WINDOW, housePanels, isHousePiece } from './house-joinery.ts'
import { finish } from './slices.ts'
import { tradeOf } from './cabinet-signs.ts'
import { tearPanels } from './joinery-damage.ts'
import { hashStr, signFits } from './sign-slots.ts'
import type { SignSpec } from './storefront-signs.ts'
import { pavementAt, type NeighborhoodLand } from './places-data.ts'
import { packPavement } from './street-trim.ts'
import type { WalkInPlacement } from './walkin-interiors.ts'

const paint = palette()
export const RUN_FLOATS = 12
export const RUN = { x: 0, ground: 1, z: 2, width: 3, nx: 4, nz: 5, seed: 6, canopy: 7, edited: 8, form: 9, height: 10, glass: 11 }
// Keep complete sash returns and the far shops in dense blocks (640 KiB).
export const MAX_PANELS = 8192

// The same integer origin is used by Wasm, the sign instances and the view.
// World positions are reconstructed only in JS doubles for layout queries.
export interface StreetPanels {
  originX: number
  originZ: number
  data: Float32Array<ArrayBuffer>
  /** Sign ID to ornament flag word, the first piece's when the board is broken. The atlas decides when the name is ready. */
  fascias?: ReadonlyMap<string, number>
  /** The core's list of street faces it was made from (`RUN`), from the same origin. */
  runs?: Float32Array<ArrayBuffer>
}

/**
 * The rooms drawn behind the glass (shop-shading.ts `shopRoom`): 0 bottles behind a counter, 1 a salon's mirrors and
 * chair, 2 a grocer's tins and fruit, 3 a bakery's loaves and cakes, 4 a gift shop's vases, 5 a bookshop's shelves.
 */
const ROOM_OF: Readonly<Record<string, number>> = {
  salon: 1, grocery: 2, corner_store: 2, supermarket: 2, market: 2, pharmacy: 2, bakery: 3, coffee: 3, ice_cream: 3,
  boutique: 4, florist: 4, books: 5,
}
/** The room of the shop whose sign hangs over the window; one with no name in the directory has any of them but a salon. */
export const roomOf = (category: string | undefined, seed: number) =>
  category === undefined ? [0, 2, 3, 4, 5][(hashStr(`${seed}`) >>> 7) % 5] : ROOM_OF[category] ?? 0

/** A wordless neon blade's tube (by fives, sign-light.ts `BLADE_LIGHTS`) and its picture. */
export const neonPick = (seed: number) => (hashStr(`n${seed}`) >>> 7) % 25

/** How far out the joinery's end returns stand, and how far back one goes where no wall stands beside it, cells. */
const END_FRONT = 3.1, END_BACK = -11.1
/** How far back a shopfront's end has to go to meet its own wall or its neighbour's at every height, cells out from the wall's plane. */
function endDepth(
  land: NeighborhoodLand, wallX: (u: number, out: number) => number, wallZ: (u: number, out: number) => number,
  ground: number, side: number, h: number,
): number {
  const solid = (u: number, out: number, v: number) => land.world_kind(Math.floor(wallX(side * u, out)), ground + v, Math.floor(wallZ(side * u, out)))
  // Two cells deep, so a rail or a pipe in front of a recess does not count as its wall.
  const stands = (u: number, out: number, v: number) => solid(u, out, v) && solid(u, out - 1, v)
  let back = -1
  for (const v of [6, 19, 33]) {
    // Most fronts have their own wall at the plane: two reads a height. Only a height that needs more goes further back.
    while (back > END_BACK && !stands(h - 1.2, back, v) && !stands(h + 1.2, back, v)) back--
  }
  return Math.max(END_BACK, back - 0.4)
}

/** The joinery of the streets round the eye, all at once: `shopJoinerySteps` run to its end. */
export function shopJoinery(...of: Parameters<typeof shopJoinerySteps>): StreetPanels {
  return finish(shopJoinerySteps(...of))
}

/**
 * The same, stopping after every front and every sign: a block of shops takes 4 to 7 ms, and a frame has one to spare
 * (#2590). `signs` is written as it goes, so it is the caller's own list until the last step gives the panels.
 */
export function* shopJoinerySteps(
  land: NeighborhoodLand | undefined, eyeX: number, eyeZ: number, signs: SignSpec[], doors: readonly WalkInPlacement[],
  keepClear?: (x: number, z: number) => boolean, tenantTrim = SHOP_WINDOWS,
  fronts = STREET_FRONTS,
): Generator<void, StreetPanels, void> {
  const originX = Math.trunc(eyeX), originZ = Math.trunc(eyeZ)
  if (!land?.bay_street_faces_local || !land.bay_street_face_count || !land.memory) return { originX, originZ, data: new Float32Array() }
  const ptr = land.bay_street_faces_local(originX, originZ)
  // world_kind can grow Wasm memory, invalidating a borrowed typed array.
  const runs = new Float32Array(land.memory.buffer, ptr >>> 0, land.bay_street_face_count() * RUN_FLOATS).slice()
  // Preserve the whole glazed frontage as well as the approach. The local
  // room axis points left as seen from the street, opposite the sign axis.
  const openings = doors.map(d => {
    const along = d.doorLocalX - d.widthM / 2
    const depth = (d.recessM ?? 0) + 1.5
    const glazing: Footprint = { x: d.doorX + along * d.nz + d.nx * depth * 0.5,
      z: d.doorZ - along * d.nx + d.nz * depth * 0.5, cos: d.nz, sin: d.nx,
      halfWidth: d.widthM * 0.5, halfDepth: depth * 0.5 + 0.35 }
    return { glazing, entry: entranceCorridor(d.doorX, d.doorZ, d.nx, d.nz, 3.3, d.recessM), floor: d.floorYCells }
  })
  const windows: number[] = []
  const order: number[] = []
  let housePieces = 0
  for (let i = 0; i < runs.length; i += RUN_FLOATS) {
    const form = runs[i + RUN.form]
    if (form === 10 || form === 11 || form === HOUSE_WINDOW) windows.push(i)
    // The fronts that architectural forms draw have pieces of their own, made below (house-joinery.ts).
    if (isHousePiece(form)) housePieces++
    else order.push(i)
  }
  const distance = (i: number) => (originX + runs[i] - eyeX) ** 2 + (originZ + runs[i + 2] - eyeZ) ** 2
  order.sort((a, b) => distance(a) - distance(b))
  const panels: number[] = []
  const fascias = new Map<string, number>()
  const unnamed: StreetFront[] = []
  for (const i of order) {
    yield
    if (panels.length > (MAX_PANELS - 40) * 20) break
    const x = originX + runs[i + RUN.x], y = runs[i + RUN.ground], z = originZ + runs[i + RUN.z], width = runs[i + RUN.width]
    const nx = runs[i + RUN.nx], nz = runs[i + RUN.nz], seed = runs[i + RUN.seed], canopy = runs[i + RUN.canopy]
    const h = width * 0.5, rx = nz, rz = -nx
    const wallX = (u: number, out: number) => x + rx * u + nx * out
    const wallZ = (u: number, out: number) => z + rz * u + nz * out
    const form = runs[i + RUN.form], height = runs[i + RUN.height]
    const flags = runs[i + RUN.edited], edited = flags & 3
    // Something broke in the box round this run. What was hit goes (joinery-damage.ts), what stands beside it stays.
    if ((edited & 1) && !land.world_trim_edited) continue
    const footprint = { x: x / 10, z: z / 10, cos: nz, sin: nx, halfWidth: h / 10, halfDepth: 1.4 }
    let walkIn = false, floor = -Infinity, lintel = -Infinity
    for (const opening of openings) {
      if (!footprintsMeet(footprint, opening.entry) && !footprintsMeet(footprint, opening.glazing)) continue
      // An upstairs sash stays, but its apron can reach for the pavement.
      if (y > opening.floor + 33) { lintel = Math.max(lintel, opening.floor + 24); continue }
      walkIn = true
      floor = Math.max(floor, opening.floor)
    }
    // #1443. Where the shop itself stands in cells there is no paint before it, and what hangs on it (the board, the
    // cloth) goes only where the cells it hangs from are hit. The core's own answer is for a square box round the
    // whole front: on a turned street that takes in half the shop next door, whose paint has to stay too.
    const front: StreetFront = { x, z, ground: y, width, nx, nz, seed, canopy: canopy > 0, canvas: runs[i + RUN.glass], room: 0 }
    const real = !form && tenantTrim && !walkIn && fronts.laid(front)
    const hit = (low: number, high: number, back: number, out: number) => {
      const pieces = Math.max(1, Math.ceil(width / 3)), half = width / pieces / 2
      for (let n = 0; n < pieces; n++) {
        const u = (n + 0.5) * width / pieces - h, mid = (back + out) / 2
        const dx = Math.abs(rx) * half + Math.abs(nx) * (out - back) / 2, dz = Math.abs(rz) * half + Math.abs(nz) * (out - back) / 2
        if (land.world_trim_edited!(Math.floor(wallX(u, mid) - dx), Math.floor(y + low), Math.floor(wallZ(u, mid) - dz),
          Math.floor(wallX(u, mid) + dx), Math.floor(y + high), Math.floor(wallZ(u, mid) + dz))) return true
      }
      return false
    }
    const damaged = !form && tenantTrim && !walkIn && (edited & 1) && land.world_trim_edited
    const bare = damaged ? !real && hit(-4, 30, -2, 2) : false
    const boardGone = damaged ? hit(31, 37, -1, 3) : false
    // From three cells out: these boxes are square to the map, and on a turned wall a nearer one takes in the panes behind.
    const clothGone = damaged ? boardGone || hit(26, 32, 3, 12) : false
    const torn = (edited & 1) && !damaged, first = panels.length
    // cross(right, up + slope * outward). The shader flips the normal
    // for the reverse side of a two-sided soffit or canvas.
    const normal = (rise: number, slope: number, reach: number) => {
      const length = Math.hypot(rise, slope)
      panels.push(nx * rise / length, -slope / length, nz * rise / length, reach)
    }
    if (form) {
      const apron = form === 11 ? Math.max(8.3, canopy) : 1.45
      if (walkIn && y - apron < floor + 24) continue
      const glass = runs[i + RUN.glass]
      // Pavement over this face's base, just out from the wall.
      const kerbside = (u: number) => pavementAt(land, Math.floor(wallX(u, 3)), Math.floor(wallZ(u, 3))) - y
      const face = (mat: number, u: number, low: number, high: number, depth: number, half: number, slope = 0) => {
        panels.push(wallX(u, depth), y + (low + high) / 2, wallZ(u, depth), -mat, rx * half, 0, rz * half, 1,
          nx * slope, (high - low) / 2, nz * slope, 0)
        normal((high - low) / 2, slope, 570)
        if (mat === 26) {
          // Linear RGB of the actual wall, including changes of house
          // paint along a row where the original colour was guessed.
          const ci = (glass || 4) * 4
          panels.push(height, paint[ci], paint[ci+1], paint[ci+2])
        } else if (mat === 16) {
          panels.push(2 * half, seed, high - low, glass)
        } else if (mat === 24) {
          panels.push(width, seed, height, packPavement(kerbside(u - half + 1), kerbside(u + half - 1)))
        } else {
          panels.push(width, seed, height, glass)
        }
      }
      if (form === 26) {
        // A single full-height body on each of the three wall planes.
        // The intersections of adjacent offsets advance by tan(22.5°).
        // Extend the outside ends of the two cheeks into the main wall.
        const wrap = (mat: number, lo: number, hi: number, depth: number, slope = 0) => {
          const lip = Math.abs(depth + slope) * (Math.SQRT2 - 1) + 0.10
          const tail = mat === 26 ? 4.25 : 0.2
          const l = canopy < 0 ? tail : lip, r = canopy > 0 ? tail : lip
          face(mat, (r - l) * 0.5, lo, hi, depth, h + (l + r) * 0.5, slope)
        }

        // The backing sits inside the painted piers. Only a gap at the
        // edge of a recessed sash should expose this layer.
        wrap(26, 0.45, height - 4, -0.76)
        wrap(15, 0, 1.65, 2.95)
        wrap(14, 0, 0, 1.22, 1.73)
        wrap(13, height - 5.7, height + 0.1, 4.25)
        wrap(14, height - 5.7, height - 5.7, 2.97, 1.28)
        wrap(15, height - 0.75, height + 2.3, 5.55)
        wrap(14, height - 0.75, height - 0.75, 4.88, 0.67)
      } else if (form === 25) {
        face(25, 0, -2.5, height, 1.23, h)
        face(15, 0, height - 0.4, height + 1.2, 2.2, h + 0.55)
        face(14, 0, height - 0.4, height - 0.4, 1.65, h + 0.55, 0.55)
      } else if (form === 24) {
        const mid = (glass - canopy) * 0.5, half = h + (glass + canopy) * 0.5 + 0.18
        face(24, mid, 0, height, 1.12, half)
        face(12, mid, height - 1.35, height, 1.25, half)
      } else if (form === 20) {
        face(20, 0, 0, height, 1.45, h)
      } else if (form === 13 || form === 19) {
        // The core returns the two mitre slopes in the unused canopy and
        // glass fields of a continuous cornice or stringcourse.
        const rail = (mat: number, lo: number, hi: number, depth: number, reach: number, slope = 0) => {
          const l = canopy * reach, r = glass * reach
          face(mat, (r - l) * 0.5, lo, hi, depth, h + (l + r) * 0.5 + 0.16, slope)
        }
        if (form === 13) {
          rail(13, -0.7, 5.1, 6.6, 6.6)
          rail(14, -0.7, -0.7, 3.1, 6.6, 3.5)
          rail(15, 4.25, 7.3, 8.2, 8.2)
          rail(14, 4.25, 4.25, 7.4, 8.2, 0.8)
        } else {
          rail(15, -0.35, 2.2, 3.1, 3.1)
          rail(14, -0.35, -0.35, 1.4, 3.1, 1.7)
        }
      } else if (form === 17) {
        // Fluted posts with a built-up lintel and a glazed transom.
        face(17, 0, canopy + 0.8, height, -0.78, h - 0.75)
        for (const s of [-1, 1]) {
          face(18, s * (h + 0.75), 0, height + 0.5, 3.0, 1.94)
          face(12, s * (h + 0.75), height - 3.9, height - 2.35, 4.15, 2.46)
          if (canopy >= 8) {
            face(18, s * (h + 1.0), 0, 11.3, 10.1, 1.8)
            for (let step = 0; step < 4; step++) {
              // Solid sides along both flights return into the pilasters.
              const top = 12.5 + Math.max(0, step - 1) * 1.8
              const offset = 8.95 - 2.55 * step
              for (const edge of [6.85, 10.25]) {
                panels.push(wallX(s * edge, offset), y + top * 0.5, wallZ(s * edge, offset), -21,
                  nx * 1.32, 0, nz * 1.32, 1, 0, top * 0.5, 0, 0, s * rx, 0, s * rz, 570, width, seed, top, 0)
              }
              face(15, s * (h + 1.0), top, top, offset, 1.84, 1.32)
            }
            face(15, s * (h + 1.0), 11.3, 12.9, 10.65, 2.1)
          }
        }
        face(15, 0, height - 0.6, height + 2.55, 6.6, h + 3.65)
        face(14, 0, height - 0.6, height - 0.6, 3.1, h + 2.8, 3.6)
      } else if (form === 11) {
        const frame = 0.79 * h
        face(11, 0, -0.42, height + 0.21, 0.84, frame)
        face(12, 0, -1.45, 0.02, 2.16, frame + 0.4)
        face(15, 0, height - 0.13, height + 0.96, 1.4, frame + 0.36)
        face(14, 0, -1.45, -1.45, 0.78, frame + 0.4, 1.38)
        face(14, 0, height - 0.13, height - 0.13, 0.5, frame + 0.36, 0.9)
        for (const s of [-1, 1]) {
          panels.push(wallX(s * frame, 0), y + height * 0.5, wallZ(s * frame, 0),
            -21, nx * 0.85, 0, nz * 0.85, 1, 0, height * 0.5 + 0.3, 0, 0, s * rx, 0, s * rz, 570, width, seed, height, glass)
        }
        if (canopy >= 7) {
          face(16, 0, -6.28, -1.72, 1.05, frame)
          face(15, 0, -8.3, -5.87, 3.15, h + 1.4)
          face(14, 0, -8.3, -8.3, 1.22, h + 1.4, 1.93)
          if (canopy > 18) {
            // Above a high shop head the first full sash may be a storey
            // away. Break up the blind apron with recessed wood panels.
            // It stops over the lintel of a room the player can walk into.
            const low = Math.max(3.0 - canopy, lintel - y)
            if (low < -11.2) face(16, 0, low, -10.2, 1.05, frame)
          }
        }
      } else {
        face(form, 0, -0.6, height + 0.75, 1.22, h + 0.3)
        face(12, 0, -1.45, 0.04, 2.15, h + 0.96)
        face(15, 0, height - 0.14, height + 1.54, 2.05, h + 1.0)
        face(14, 0, -1.45, -1.45, 0.94, h + 0.96, 1.22)
        face(14, 0, height - 0.14, height - 0.14, 0.94, h + 1.00, 1.22)
        // Return the two sides of the casing into the actual opening.
        for (const s of [-1, 1]) {
          panels.push(wallX(s * (h + 0.3), 0.51), y + height * 0.5, wallZ(s * (h + 0.3), 0.51),
            -21, nx * 0.74, 0, nz * 0.74, 1, 0, height * 0.5 + 0.6, 0, 0, s * rx, 0, s * rz, 570, width, seed, height, glass)
        }
      }
      if (torn) tearPanels(land, panels, first, { x, z, ground: y, nx, nz }, undefined, MAX_PANELS * 20)
      continue
    }
    // The existing room owns everything up to and including its transom.
    // Damage releases the entire surface to the editable voxel wall.
    const backed = (u: number) => {
      const a = Math.floor(wallX(u, -12)), b = Math.floor(wallZ(u, -12))
      // A fitted shell carves the space behind the lintel into air. The
      // core checks its wall for subsequent edits independently of the room.
      return (walkIn || land.world_kind(a, y + 34, b) || (torn && land.world_trim_edited!(a, y + 34, b, a, y + 34, b))) && !keepClear?.(wallX(u, 6) / 10, wallZ(u, 6) / 10)
    }
    if (floor > y + 6 || !backed(0) || !backed(h * 0.72) || !backed(-h * 0.72)) continue
    // Sign centres come from the directory. Fit the fascia to the tenant below
    // it, keeping the sign's own style and reserving the entire slope below.
    let slot = -1, cost = Infinity
    for (let j = 0; j < signs.length; j++) {
      const s = signs[j]
      if (s.kind !== 'fascia' || fascias.has(s.id) || s.normal[0] * nx + s.normal[2] * nz < 0.95) continue
      const dx = s.at[0] - x, dz = s.at[2] - z
      const along = dx * rx + dz * rz, out = dx * nx + dz * nz
      if (Math.abs(along) > h || out < -14 || out > 24) continue
      const score = Math.abs(along) + Math.abs(out) * 0.4
      if (score < cost) { slot = j; cost = score }
    }
    let reserved: string | undefined
    if (!walkIn && !(flags & 4) && slot < 0) unnamed.push({ ...front, room: roomOf(undefined, seed) })
    const room = roomOf(slot < 0 ? undefined : tradeOf(signs[slot].title, signs[slot].category), seed)
    let fabric = runs[i + RUN.glass]
    if (slot >= 0 && (!tenantTrim || h >= 10.3)) {
      const s = signs[slot]
      const half = Math.min(h - 2.3, Math.max(11, s.title.length * 1.2))
      const candidate: SignSpec = { ...s, at: [wallX(0, 4.3), y + 34.68, wallZ(0, 4.3)], normal: [nx, 0, nz],
        hu: [rx * half, 0, rz * half], hv: [0, 2.28, 0], style: { ...s.style, glow: true } }
      // Preserve a shared wall's existing sign allocation on crowded corners.
      if (signFits(signs, slot, candidate)) {
        signs[slot] = candidate
        reserved = s.id
        if (tenantTrim) {
          // Pairs of plain and striped bolts in the canvas palette.
          const key = hashStr(s.id), alternate = key & 1
          fabric = s.category === 'florist' ? (alternate ? 1 : 5)
            : s.category === 'coffee' ? (alternate ? 4 : 0)
            : s.category === 'bakery' ? (alternate ? 2 : 0)
            : s.category === 'service' || s.category === 'laundry' ? 3
            : key % 6
        }
      }
    }
    // Local coordinates are across, up and out from the wall in 10 cm cells.
    // The negative material number distinguishes joinery from atlas lettering.
    const quad = (material: number, u: number, v: number, d: number, w: number, height: number, slope = 0) => {
      panels.push(wallX(u, d), y + v, wallZ(u, d), -material, rx * w, 0, rz * w, 1,
        nx * slope, height, nz * slope, 0)
      normal(height, slope, 830)
      panels.push(width, material >= 6 ? fabric : seed, canopy, material === 1 ? room : 0)
    }
    // A located door and its two lights already occupy the voxel wall.
    // Keep the fascia and canopy, but never draw a second door at one end.
    if (!walkIn && !real && !bare && !(flags & 4)) quad(1, 0, 14, 1.3, h, 18)
    const cap = 37.5
    if (!boardGone) {
      if (reserved !== undefined) fascias.set(reserved, panels.length + 19)
      quad(2, 0, (31 + cap) / 2, 3.1, h, (cap - 31) / 2)
      quad(3, 0, cap, 3.6, h, 0.51)
    }
    if (!walkIn && !real && !bare) for (const side of [-1, 1]) {
      quad(4, side * (h - 1.1), 14, 2.7, 1.1, 18)
      // Return the two ends to the wall: the shop's own or its neighbour's, whichever stands further out. One that
      // went back a full metre everywhere was a blank slab four metres high beside every recess (#2504).
      const back = endDepth(land, wallX, wallZ, y, side, h)
      const half = (END_FRONT - back) / 2
      panels.push(wallX(side * h, END_FRONT - half), y + (cap - 4) / 2, wallZ(side * h, END_FRONT - half), -5, nx * half, 0, nz * half, 1,
        0, (cap + 4) / 2, 0, 0, side * rx, 0, side * rz, 830, width, runs[i + RUN.glass], canopy, half * 2)
    }
    // Short double-sided enamel blade mounted above the awning. Leave room
    // for existing directory blades, and vary from block to block.
    if (canopy && (seed % 7 === 4 || seed % 13 === 6) && width >= 36 && !signs.some(s =>
      s.kind === 'blade' && Math.hypot(s.at[0] - x, s.at[2] - z) < width)) {
      // The bracket needs masonry from the bottom fixing to the top
      // fixing. Try both outer piers, then the spaces between sashes.
      const pier = [h - 3.4, 3.4 - h, h / 2, -h / 2, 0].find(u => !windows.some(j => {
        const base = runs[j + RUN.ground]
        if (base > y + 58 || base + runs[j + RUN.height] < y + 39) return false
        const dx = runs[j] - runs[i], dz = runs[j + RUN.z] - runs[i + RUN.z]
        const out = dx * nx + dz * nz
        return out > -11 && out < 15 && Math.abs(dx * rx + dz * rz - u) < runs[j + RUN.width] / 2 + 2.0
      }))
      if (pier !== undefined && (!edited ||
          land.bay_street_blade_edited?.(i / RUN_FLOATS, pier, originX, originZ) === 0)) {
        const u = pier
        for (const v of [42, 55]) {
          panels.push(wallX(u, -1.65), y + v, wallZ(u, -1.65), -5, nx * 7.35, 0, nz * 7.35, 1,
            0, 0.45, 0, 0, rx, 0, rz, 830, width, seed, 0, 0)
        }
        panels.push(wallX(u, 10), y + 48.5, wallZ(u, 10), -9, nx * 4.5, 0, nz * 4.5, 1,
          0, 9.5, 0, 0, rx, 0, rz, 830, width, seed, 0, neonPick(seed))
        // The picture is set back in a painted steel tray a hand deep.
        const tray = (d: number, v: number, hu: readonly [number, number, number], hv: readonly [number, number, number], n: readonly [number, number, number]) =>
          panels.push(wallX(u, d), y + v, wallZ(u, d), -5, ...hu, 1, ...hv, 0, ...n, 830, width, seed, 0, 0)
        for (const s of [-1, 1]) {
          tray(10 + s * 4.5, 48.5, [rx * 1.1, 0, rz * 1.1], [0, 9.5, 0], [s * nx, 0, s * nz])
          tray(10, 48.5 + s * 9.5, [nx * 4.5, 0, nz * 4.5], [rx * 1.1, 0, rz * 1.1], [0, s, 0])
        }
      }
    }
    if ((canopy || real) && floor <= y + 1 && !clothGone) {
      // A continuous canvas lining closes the canopy from below. End
      // returns stop at the lining, above the scalloped hem.
      quad(22, 0, 26.48, 7.2, h, 0, 6.55)
      quad(6, 0, 30.85, 8.2, h, 1.5, -5.6)
      quad(7, 0, 27.5, 13.8, h, 1.9)
      for (const side of [-1, 1]) {
        panels.push(wallX(side * h, 8.2), y + 29.42, wallZ(side * h, 8.2), -8,
          nx * 5.6, 0, nz * 5.6, 1, 0, 2.94, 0, 0, side * rx, 0, side * rz, 830, width, fabric, canopy, 0)
      }
    }
    if (torn) {
      const board = tearPanels(land, panels, first, { x, z, ground: y, nx, nz },
        reserved === undefined ? undefined : fascias.get(reserved), MAX_PANELS * 20)
      if (reserved !== undefined) { if (board === undefined) fascias.delete(reserved); else fascias.set(reserved, board) }
    }
  }
  // An unfitted directory board can straddle an adjacent residential
  // entry or sash. Stay within its own allotted width and leave clearance
  // for the projecting trim above the opening.
  if (tenantTrim) for (let index = signs.length - 1; index >= 0; index--) {
    yield
    const sign = signs[index]
    if (sign.kind !== 'fascia' || fascias.has(sign.id)) continue
    const [nx, , nz] = sign.normal, [x, y, z] = sign.at
    const half = Math.hypot(sign.hu[0], sign.hu[2])
    const blocked: [number, number][] = []
    for (let i = 0; i < runs.length; i += RUN_FLOATS) {
      const form = runs[i + RUN.form]
      if (form !== 10 && form !== 11 && form !== 17 && form !== HOUSE_WINDOW) continue
      if (nx * runs[i + RUN.nx] + nz * runs[i + RUN.nz] < 0.95) continue
      const base = runs[i + RUN.ground]
      if (y + sign.hv[1] < base - 1.5 || y - sign.hv[1] > base + runs[i + RUN.height] + (form === 17 ? 7 : 2)) continue
      const dx = originX + runs[i] - x, dz = originZ + runs[i + RUN.z] - z
      if (Math.abs(dx * nx + dz * nz) > 18) continue
      const u = dx * nz - dz * nx, edge = runs[i + RUN.width] * 0.5 + 4
      if (u + edge > -half && u - edge < half) blocked.push([u - edge, u + edge])
    }
    if (!blocked.length) continue
    // Sweep overlapping trim from left to right, including the gap after
    // the last opening. Keep the widest readable gap clear of other signs.
    blocked.sort((a, b) => a[0] - b[0])
    blocked.push([half, half])
    const minHalf = Math.max(8, sign.title.length * 1.2)
    let lo = -half, best: SignSpec | undefined, widest = 0
    for (const [hi, end] of blocked) {
      const mid = (hi + lo) / 2, w = (hi - lo) / 2
      lo = Math.max(lo, end)
      if (w < minHalf || w <= widest) continue
      const moved: SignSpec = { ...sign, at: [x + mid * nz, y, z - mid * nx],
        hu: [w * nz, 0, -w * nx], hv: [0, Math.min(sign.hv[1], w / 4), 0] }
      if (signFits(signs, index, moved)) { best = moved; widest = w }
    }
    if (best) signs[index] = best
    else signs.splice(index, 1)
  }
  yield
  if (tenantTrim) fronts.publish(unnamed)
  for (let i = 0; i < panels.length; i += 20) {
    panels[i] -= originX
    panels[i + 2] -= originZ
  }
  if (!housePieces) return { originX, originZ, data: new Float32Array(panels), fascias, runs }
  // Theirs come after the shops', whose places in the list the fascias remember.
  const data = new Float32Array(panels.length + housePieces * 20)
  data.set(panels)
  return { originX, originZ, data: data.subarray(0, housePanels(runs, data, panels.length)), fascias, runs }
}
