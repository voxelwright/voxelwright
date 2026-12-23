// An AI billboard as cells of the city (#2450): its shape from its record, which part of its panel still stands, and
// when it counts as taken down. Nothing here touches the page, so node checks it (test/ad-boards.mjs) and the
// placement tool (place.mjs) asks the same shape what room a board needs.
//
//   pole    a freeway bulletin, 14.6 x 4.4 m, both sides sold, on one column of concrete: a rocket cuts the column and
//           the board comes down whole, or takes most of the panel out
//   roof    the same panel on legs from a roof
//   kiosk   a poster at the kerb, 1.4 x 2.2 m, on a plinth
//
// Units are world cells (10 cm). A board faces `bearing`, degrees clockwise from north (north is -z).
import { boxes, type Edit } from '../../../../../engine/page/edits.ts'

export type BoardKind = 'pole' | 'roof' | 'kiosk'
export interface BoardRecord {
  /** Kept in players' saves: never given to another board, never renamed. */
  readonly id: string
  readonly kind: BoardKind
  /** The ad on its face, and on its back (ads.ts), or null where the back is bare. */
  readonly ads: readonly [string, string | null]
  /** The middle of its panel over the ground, x and z. */
  readonly at: readonly [number, number]
  /** The lowest ground or roof under it, and the bottom of its panel. */
  readonly foot: number
  readonly base: number
  readonly bearing: number
  /** Where it stands, as a person would say it (the road). */
  readonly where: string
}

export const PANEL: Record<BoardKind, { wide: number; high: number; deep: number }> = {
  pole: { wide: 146, high: 44, deep: 6 },
  roof: { wide: 146, high: 44, deep: 6 },
  kiosk: { wide: 14, high: 22, deep: 4 },
}
/** How the panel is looked at to say what still stands: tiles across and up (a bit each in a screen's mask, so 32 at most). */
export const TILES: Record<BoardKind, readonly [number, number]> = { pole: [8, 3], roof: [8, 3], kiosk: [2, 3] }
/** A board is down when no more than this share of its panel is left: one rocket in the middle of it, or its column cut. */
export const DOWN_AT = 0.5

// Materials (engine/core/src/kinds.rs) and the greys of what holds a board up.
const CONCRETE = 7, PLASTER = 9, STEEL = 12, LAMP = 15
const GREY = 9 << 8, DARK = 12 << 8, PALE = 1 << 8
/** How far the picture stands off the panel's middle: over the corners of the cells of a panel at an angle to them. */
export const faceOut = (kind: BoardKind) => PANEL[kind].deep / 2 + 1.1

export interface Frame { normal: [number, number]; right: [number, number] }
/** Which way a board faces and which way is right for who reads it, as x and z. */
export function frameOf(bearing: number): Frame {
  const a = (bearing * Math.PI) / 180, normal: [number, number] = [Math.sin(a), -Math.cos(a)]
  return { normal, right: [normal[1], -normal[0]] }
}

/** The runs of cells along x that a block covers, `u` along the board and `w` out of its face, on each row of z. */
function rows(at: readonly [number, number], { normal, right }: Frame, u0: number, u1: number, w0: number, w1: number): [number, number, number][] {
  const out: [number, number, number][] = [], zs: number[] = []
  for (const u of [u0, u1]) for (const w of [w0, w1]) zs.push(at[1] + right[1] * u + normal[1] * w)
  const low = Math.floor(Math.min(...zs)), high = Math.ceil(Math.max(...zs))
  for (let z = low; z < high; z++) {
    // Where the row through the cells' middles enters and leaves both pairs of sides.
    const dz = z + 0.5 - at[1]
    let from = -Infinity, to = Infinity
    for (const [axis, a, b] of [[right, u0, u1], [normal, w0, w1]] as const) {
      const rest = axis[1] * dz
      if (Math.abs(axis[0]) < 1e-9) { if (rest < a || rest >= b) { from = Infinity; break } continue }
      const s = (a - rest) / axis[0], t = (b - rest) / axis[0]
      from = Math.max(from, Math.min(s, t)); to = Math.min(to, Math.max(s, t))
    }
    const x0 = Math.ceil(at[0] + from - 0.5), x1 = Math.ceil(at[0] + to - 0.5)
    if (x1 > x0) out.push([x0, x1, z])
  }
  return out
}

/** Where a board is and how big, for the picture, the map and the look at what stands. */
export interface BoardShape {
  frame: Frame
  mid: [number, number, number]
  wide: number
  high: number
  box: Edit['box']
}
export function shapeOf(b: BoardRecord): BoardShape {
  const { wide, high } = PANEL[b.kind], frame = frameOf(b.bearing), reach = wide / 2 + 14
  return {
    frame, wide, high, mid: [b.at[0], b.base + high / 2, b.at[1]],
    box: [Math.floor(b.at[0] - reach), b.foot - 8, Math.floor(b.at[1] - reach), Math.ceil(b.at[0] + reach), b.base + high + 4, Math.ceil(b.at[1] + reach)],
  }
}

/** A board's cells as one edit. `colours` are the palette bytes of its two faces (kinds.rs `colour`). */
export function boardEdit(b: BoardRecord, colours: readonly [number, number]): Edit {
  const { wide, high, deep } = PANEL[b.kind], frame = frameOf(b.bearing), words: number[] = []
  const block = (u0: number, u1: number, w0: number, w1: number, y0: number, y1: number, kind: number) => {
    if (y1 > y0) for (const [x0, x1, z] of rows(b.at, frame, u0, u1, w0, w1)) words.push(x0, x1, y0, y1, z, z + 1, kind)
  }
  const top = b.base + high, half = wide / 2, thick = deep / 2
  // Two skins, each the colour of its ad, so the edge of a board and what is left of it look like it.
  block(-half, half, 0, thick, b.base, top, PLASTER | (colours[0] << 8))
  block(-half, half, -thick, 0, b.base, top, PLASTER | (colours[1] << 8))
  if (b.kind === 'kiosk') {
    block(-half - 1, half + 1, -thick - 1, thick + 1, b.foot - 4, b.base, CONCRETE | DARK)
    block(-half - 1, half + 1, -thick - 1, thick + 1, top, top + 2, CONCRETE | DARK)
    for (const [u0, u1] of [[-half - 1, -half], [half, half + 1]]) block(u0, u1, -thick, thick, b.base, top, CONCRETE | DARK)
    return boxes(Int32Array.from(words), shapeOf(b).box)
  }
  // What it stands on: a beam along its foot, and a walkway under each face with the lamps that light it.
  block(-half, half, -thick, thick, b.base - 3, b.base, STEEL | GREY)
  for (const side of [1, -1]) {
    const from = side > 0 ? thick : -thick - 11, to = side > 0 ? thick + 11 : -thick
    block(-half, half, side > 0 ? to - 4 : from, side > 0 ? to : from + 4, b.base - 3, b.base - 2, STEEL | DARK)
    for (const u of [-54, -18, 18, 54]) {
      block(u - 1, u + 1, from, to, b.base - 3, b.base - 2, STEEL | GREY)
      block(u - 3, u + 3, side > 0 ? to - 2 : from, side > 0 ? to : from + 2, b.base - 2, b.base, LAMP | PALE)
    }
  }
  if (b.kind === 'pole') block(-5, 5, -5, 5, b.foot - 8, b.base - 3, CONCRETE | GREY)
  else for (const u of [-62, -31, 0, 31, 62]) block(u - 2, u + 2, -thick, thick, b.foot - 2, b.base - 3, CONCRETE | GREY)
  return boxes(Int32Array.from(words), shapeOf(b).box)
}

/** Which tiles of a board's panel stand, a bit each, across from the reader's left then up: `solid` looks at one cell. */
export function standing(b: BoardRecord, solid: (x: number, y: number, z: number) => boolean): number {
  const { frame: { right }, mid, wide, high } = shapeOf(b), [cols, rws] = TILES[b.kind]
  let mask = 0
  for (let j = 0; j < rws; j++) for (let i = 0; i < cols; i++) {
    let there = 0
    for (const s of [0.2, 0.5, 0.8]) for (const t of [0.25, 0.75]) {
      const u = ((i + s) / cols - 0.5) * wide, y = b.base + ((j + t) / rws) * high
      if (solid(Math.floor(mid[0] + right[0] * u), Math.floor(y), Math.floor(mid[2] + right[1] * u))) there++
    }
    if (there > 3) mask |= 1 << (j * cols + i)
  }
  return mask >>> 0
}
/** The tiles as the back's reader sees them: the same rows, right to left. */
export function mirrored(mask: number, kind: BoardKind): number {
  const [cols, rws] = TILES[kind]
  let out = 0
  for (let j = 0; j < rws; j++) for (let i = 0; i < cols; i++) if ((mask >>> (j * cols + i)) & 1) out |= 1 << (j * cols + cols - 1 - i)
  return out >>> 0
}
export function shareOf(mask: number, kind: BoardKind): number {
  let on = 0
  for (let m = mask >>> 0; m; m &= m - 1) on++
  return on / (TILES[kind][0] * TILES[kind][1])
}
export const isDown = (mask: number, kind: BoardKind) => shareOf(mask, kind) <= DOWN_AT
