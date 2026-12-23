// An AI billboard as cells of the city (#2450): its shape from its record, which part of its panel still stands, and
// when it counts as taken down. Nothing here touches the page, so node checks it (test/ad-boards.mjs) and the
// placement tool (place.mjs) asks the same shape what room a board needs.
//
//   pole    a freeway bulletin, 14.6 x 4.4 m, or 10 m wide where its ad is squarer (`SHORT`), both sides sold, on one
//           column of concrete: a rocket cuts the column and the board comes down whole, or takes most of the panel out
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
  /** How wide its panel is, where that is not its kind's (`PANEL`): both its ads are that shape. */
  readonly wide?: number
  /** Where it stands, as a person would say it (the road). */
  readonly where: string
}

export const PANEL: Record<BoardKind, { wide: number; high: number; deep: number }> = {
  pole: { wide: 146, high: 44, deep: 6 },
  roof: { wide: 146, high: 44, deep: 6 },
  kiosk: { wide: 14, high: 22, deep: 4 },
}
/** How wide the squarer big panel is: the shape of half the real boards (ads.ts `panel: 'short'`), not of the long bulletins. */
export const SHORT = 100
/** The shape of a picture for a board: a big panel's, the squarer one's, or a poster's (ads.ts `panel`). */
export const panelOf = (b: Pick<BoardRecord, 'kind' | 'wide'>): 'long' | 'short' | 'poster' => (b.kind === 'kiosk' ? 'poster' : b.wide === SHORT ? 'short' : 'long')
/** How the panel is looked at to say what still stands: tiles across and up (a bit each in a screen's mask, so 32 at most). */
export const TILES: Record<BoardKind, readonly [number, number]> = { pole: [8, 3], roof: [8, 3], kiosk: [2, 3] }
/**
 * How much of a panel is left, at most, when the board counts as down. A rocket carves 12 cells round where it hits
 * (combat-spells.ts `shockwaveBlast`): with what that shakes loose, one to three anywhere on a big panel do, and one
 * does for a kiosk. A big board loses its posts then (`postsOf`), so what is left of it falls.
 */
export const DOWN_AT: Record<BoardKind, number> = { pole: 0.85, roof: 0.85, kiosk: 0.5 }
/** The share of a pole's column that carries the board: with less of it left somewhere, the board is down too. */
const CARRIES = 0.5
/** Half the width of a pole's column, where the legs of a board on a roof and the lamps are along a long one, and the last blast. */
const COLUMN = 5, LEGS = [-62, -31, 0, 31, 62], LAMPS = [-54, -18, 18, 54], BREAKS = 16
/** Places along a long board, as they are along one `wide`. */
const along = (places: readonly number[], wide: number) => places.map((u) => Math.round((u * wide) / PANEL.pole.wide))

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
  const { high } = PANEL[b.kind], wide = b.wide ?? PANEL[b.kind].wide, frame = frameOf(b.bearing), reach = wide / 2 + 14
  return {
    frame, wide, high, mid: [b.at[0], b.base + high / 2, b.at[1]],
    box: [Math.floor(b.at[0] - reach), b.foot - 8, Math.floor(b.at[1] - reach), Math.ceil(b.at[0] + reach), b.base + high + 4, Math.ceil(b.at[1] + reach)],
  }
}

/** A board's cells as one edit. `colours` are the palette bytes of its two faces (kinds.rs `colour`). */
export function boardEdit(b: BoardRecord, colours: readonly [number, number]): Edit {
  const { deep } = PANEL[b.kind], { wide, high, frame, box } = shapeOf(b), words: number[] = []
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
    return boxes(Int32Array.from(words), box)
  }
  // What it stands on: a beam along its foot, and a walkway under each face with the lamps that light it.
  block(-half, half, -thick, thick, b.base - 3, b.base, STEEL | GREY)
  for (const side of [1, -1]) {
    const from = side > 0 ? thick : -thick - 11, to = side > 0 ? thick + 11 : -thick
    block(-half, half, side > 0 ? to - 4 : from, side > 0 ? to : from + 4, b.base - 3, b.base - 2, STEEL | DARK)
    for (const u of along(LAMPS, wide)) {
      block(u - 1, u + 1, from, to, b.base - 3, b.base - 2, STEEL | GREY)
      block(u - 3, u + 3, side > 0 ? to - 2 : from, side > 0 ? to : from + 2, b.base - 2, b.base, LAMP | PALE)
    }
  }
  if (b.kind === 'pole') block(-COLUMN, COLUMN, -COLUMN, COLUMN, b.foot - 8, b.base - 3, CONCRETE | GREY)
  else for (const u of along(LEGS, wide)) block(u - 2, u + 2, -thick, thick, b.foot - 2, b.base - 3, CONCRETE | GREY)
  return boxes(Int32Array.from(words), box)
}

/**
 * What a board stands on: the blasts that cut each post, so that the rest comes down. A kiosk has none: a rocket leaves
 * little of it. The core looks for what is left unheld in a box `radius * 8 + 32` cells across round a blast (far.rs
 * `blast_support_size`), and takes the sides of that for ground: so the last one is in the middle and `BREAKS` big, to
 * have the whole panel in its box. It is clear of the roof below, or of the ground.
 */
export function postsOf(b: BoardRecord): { at: [number, number, number]; radius: number }[] {
  if (b.kind === 'kiosk') return []
  const { right } = frameOf(b.bearing), y = Math.min(b.foot + 40, Math.max(b.foot + BREAKS + 2, b.base - 24))
  const cut = (u: number, y: number, radius: number) => ({ at: [Math.round(b.at[0] + right[0] * u), Math.round(y), Math.round(b.at[1] + right[1] * u)] as [number, number, number], radius })
  return [...(b.kind === 'roof' ? along(LEGS.filter((u) => u), shapeOf(b).wide).map((u) => cut(u, Math.min(b.foot + 11, b.base - 10), 8)) : []), cut(0, y, BREAKS)]
}

/** What is left of a board: which tiles of its panel stand (a bit each, across from the reader's left then up), and how much of the panel does. */
export interface Left { mask: number; share: number }
/** Looks at a board's panel: `solid` looks at one cell. */
export function standing(b: BoardRecord, solid: (x: number, y: number, z: number) => boolean): Left {
  const { frame: { right }, mid, wide, high } = shapeOf(b), [cols, rws] = TILES[b.kind]
  let mask = 0, all = 0
  for (let j = 0; j < rws; j++) for (let i = 0; i < cols; i++) {
    let there = 0
    for (let s = 0; s < 4; s++) for (let t = 0; t < 3; t++) {
      const u = ((i + (s + 0.5) / 4) / cols - 0.5) * wide, y = b.base + ((j + (t + 0.5) / 3) / rws) * high
      if (solid(Math.floor(mid[0] + right[0] * u), Math.floor(y), Math.floor(mid[2] + right[1] * u))) there++
    }
    all += there
    if (there > 6) mask |= 1 << (j * cols + i)
  }
  return { mask: mask >>> 0, share: all / (cols * rws * 12) }
}
/** Whether a pole's column is cut, or as good as: some slice of it has too little left. */
export function columnGone(b: BoardRecord, solid: (x: number, y: number, z: number) => boolean): boolean {
  if (b.kind !== 'pole') return false
  const { normal, right } = frameOf(b.bearing), at = [-3.5, 0, 3.5]
  for (let y = b.foot; y < b.base - 3; y += 3) {
    let there = 0
    for (const u of at) for (const w of at) if (solid(Math.floor(b.at[0] + right[0] * u + normal[0] * w), y, Math.floor(b.at[1] + right[1] * u + normal[1] * w))) there++
    if (there < 9 * CARRIES) return true
  }
  return false
}
/** The tiles as the back's reader sees them: the same rows, right to left. */
export function mirrored(mask: number, kind: BoardKind): number {
  const [cols, rws] = TILES[kind]
  let out = 0
  for (let j = 0; j < rws; j++) for (let i = 0; i < cols; i++) if ((mask >>> (j * cols + i)) & 1) out |= 1 << (j * cols + cols - 1 - i)
  return out >>> 0
}
/** Whether a board is down, by what is left of its panel; a column that is gone (`columnGone`) says so too. */
export const isDown = (share: number, kind: BoardKind) => share <= DOWN_AT[kind]
