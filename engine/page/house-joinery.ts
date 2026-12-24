// The smooth pieces of the fronts that architectural forms draw (#2580): windows, and the hoods, belts, rails, cornices
// and bays round them as boxes square to their wall. The core reads them from the same rules that lay the cells
// (engine/core/src/bay/forms/joinery.rs), and the sign pass draws them with the shop joinery's panels.
import { palette } from './palette.ts'

/** `RUN.form` of these pieces, and their materials in the panel shader (house-trim.ts). */
export const HOUSE_WINDOW = 50, HOUSE_PLATE = 51, HOUSE_LEVEL = 52, HOUSE_END = 53, HOUSE_ARCH = 54
/** The most of them drawn at once (1.3 MB). The core leaves out what is too small to see from where the eye is. */
export const MAX_HOUSE_PANELS = 16384

export const isHousePiece = (form: number) => form >= HOUSE_WINDOW && form <= HOUSE_ARCH

const paint = palette()
/** What a material shows where nothing is painted on it, linear RGB (paint.ts), for the few pieces of bare stuff. */
const BARE: Readonly<Record<number, readonly [number, number, number]>> = {
  7: [0.40, 0.39, 0.37], 8: [0.32, 0.12, 0.08], 9: [0.68, 0.66, 0.60], 10: [0.25, 0.15, 0.08], 12: [0.30, 0.31, 0.33], 14: [0.16, 0.15, 0.15],
}
/** A kind's colour in the 24 bits an f32 holds exactly, eight to a channel, as square roots so that dark paint keeps its steps. */
const packed = new Map<number, number>()
export function packPaint(kind: number): number {
  let word = packed.get(kind)
  if (word === undefined) {
    const ci = kind >> 8, bare = BARE[kind & 15] ?? BARE[9]
    const byte = (v: number) => Math.min(255, Math.round(Math.sqrt(Math.max(0, v)) * 255))
    const [r, g, b] = ci ? [paint[ci * 4], paint[ci * 4 + 1], paint[ci * 4 + 2]] : bare
    word = byte(r) + byte(g) * 256 + byte(b) * 65536
    packed.set(kind, word)
  }
  return word
}

/** How far off the pieces are that go in first, cells. */
const NEAR = 300
/** A kind's colour in 21 bits, seven to a channel, over the three bits of a window's look. */
const windowLook = (look: number, kind: number) => {
  const word = packPaint(kind), part = (n: number) => Math.round((word >> n & 255) / 255 * 127)
  return look + 8 * (part(0) + 128 * part(8) + 16384 * part(16))
}
/** What of a frame goes to working out walls, ms, and how many places the core reads between looks at the clock. On
 *  arrival a whole street waits: then more of each frame goes to it, for the second that takes. */
const WORK_MS = 0.5, ARRIVAL_MS = 3, ARRIVAL_WALLS = 24, WORK_PLACES = 1500
/**
 * Has the core work out the pieces of a few more walls, the nearest first, for as long as a frame has to spare. The
 * street's revision changes with every wall that is ready, and the faces are asked for again then.
 */
export function workOnHouses(land: { bay_street_work?(places: number): number }): void {
  if (!land.bay_street_work) return
  const from = performance.now()
  for (let left = 1; left;) {
    left = land.bay_street_work(WORK_PLACES)
    if (performance.now() - from >= (left > ARRIVAL_WALLS ? ARRIVAL_MS : WORK_MS)) return
  }
}

/**
 * Writes the pieces among the core's faces (`runs`, twelve words each, shop-joinery.ts `RUN`) as panels of twenty words
 * into `out` from word `at` on, and returns where the next one goes. Places stay counted from the faces' own corner.
 */
export function housePanels(runs: Float32Array, out: Float32Array, at: number): number {
  const most = Math.min(out.length, at + MAX_HOUSE_PANELS * 20)
  // The near ones first: where there are too many, the far ones stay as the cells they lie over.
  for (let n = 0; n < runs.length * 2 && at + 20 <= most; n += 12) {
    const i = n % runs.length, form = runs[i + 9]
    if (!isHousePiece(form) || (runs[i + 8] & 1)) continue
    const x = runs[i], ground = runs[i + 1], z = runs[i + 2]
    if (x * x + z * z < NEAR * NEAR !== n < runs.length) continue
    const half = runs[i + 3] / 2, nx = runs[i + 4], nz = runs[i + 5]
    const seed = runs[i + 6], canopy = runs[i + 7], height = runs[i + 10], extra = runs[i + 11]
    const level = form === HOUSE_LEVEL, end = form === HOUSE_END
    // Across, and up: a level piece reaches out from the wall instead of up, and an end reaches out instead of along.
    out[at] = x
    out[at + 1] = level ? ground : ground + height / 2
    out[at + 2] = z
    out[at + 3] = -form
    out[at + 4] = (end ? nx : nz) * half
    out[at + 5] = 0
    out[at + 6] = (end ? nz : -nx) * half
    out[at + 7] = 1
    out[at + 8] = level ? nx * height / 2 : 0
    out[at + 9] = level ? 0 : height / 2
    out[at + 10] = level ? nz * height / 2 : 0
    // The two lanes a sign's fade uses: a joinery panel never fades (storefront-signs.ts `evalFs`).
    out[at + 11] = packPaint(form === HOUSE_WINDOW ? canopy % 65536 : seed)
    // The way along the wall is (nz', -nx') of its own normal on the page and the edge's own in the core: either sign is
    // an end's true outside, and the panel is lit from both sides.
    out[at + 12] = level ? 0 : end ? nz * canopy : nx
    out[at + 13] = level ? canopy : 0
    out[at + 14] = level ? 0 : end ? -nx * canopy : nz
    // (A window: whether it is cased, how its head curves, and the paint of the reveal it is set in.)
    out[at + 15] = form === HOUSE_WINDOW ? windowLook(Math.floor(canopy / 65536) & 7, Math.floor(canopy / 524288) | Math.floor(extra / 65536) << 8) : form === HOUSE_ARCH ? canopy : 0
    out[at + 16] = half * 2
    out[at + 17] = seed
    out[at + 18] = height
    out[at + 19] = form === HOUSE_WINDOW ? extra % 65536 : extra
    at += 20
  }
  return at
}
