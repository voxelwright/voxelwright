// What a blast leaves of the painted shopfronts and window trim (shop-joinery.ts), so that a front with a hole in it is
// still that shop (#2590). A panel that was hit is cut into tiles of about two cells: a tile nothing reached is drawn as
// before, one that was reached but has its wall still behind it is drawn burst and sooty (shop-shading.ts `burst`), and
// one with no wall behind it is not drawn, nor is any cloth that was reached. The tiles of a panel that go the same way
// are drawn together, as a few rectangles of that panel.
import type { NeighborhoodLand } from './places-data.ts'

/** Floats of one panel, as storefront-signs.ts draws it. */
export const PANEL_FLOATS = 20
/** A tile's side in cells, and the most tiles along one side of a panel. */
const TILE = 2, TILES_MOST = 64
/** A piece's edges are kept in this many steps of its panel, two to a float: whole numbers that a float holds exactly. */
export const PIECE_STEPS = 2000, PIECE_BASE = 2048
const WHOLE = 0, BURST = 1, GONE = 2
/** How far behind the wall's face a hole still counts, cells: a display is that deep. And how deep a wall stands behind the
 *  paint: a cell of glass and then plaster, so one whose pane alone is out still has its wall. */
const BEHIND = 6, WALL = 3
/** Awnings are cloth: slope, hem, ends and lining. What reaches one tears it off. */
const cloth = (material: number) => material === 6 || material === 7 || material === 8 || material === 22

/** Whether the panel at `i` is a piece of a broken one, and whether that piece is burst. */
export const isPiece = (data: ArrayLike<number>, i: number) => data[i + 7] >= 2
export const isBurst = (data: ArrayLike<number>, i: number) => isPiece(data, i) && data[i + 7] % 2 === 1
/** Whether the panel after `i` is another piece of the same one: they lie together and keep its place and material. */
export const samePanel = (data: ArrayLike<number>, i: number, j: number) =>
  j < data.length && isPiece(data, i) && isPiece(data, j) && data[i] === data[j] && data[i + 1] === data[j + 1] && data[i + 2] === data[j + 2] && data[i + 3] === data[j + 3]

/** Every place of a float that the pieces of one panel share, from its place in the first of them. */
export function* flagWords(data: ArrayLike<number>, word: number): Generator<number> {
  const first = word - word % PANEL_FLOATS
  yield word
  for (let i = first + PANEL_FLOATS; samePanel(data, first, i); i += PANEL_FLOATS) yield word + i - first
}

/** The part of its panel that the one at `i` shows: across from and to, up from and to, 0 to 1. */
export function pieceEdges(data: ArrayLike<number>, i: number): [number, number, number, number] {
  if (!isPiece(data, i)) return [0, 1, 0, 1]
  const across = data[i + 7] - 2 >> 1, up = data[i + 11]
  return [Math.floor(across / PIECE_BASE), across % PIECE_BASE, Math.floor(up / PIECE_BASE), up % PIECE_BASE].map((v) => v / PIECE_STEPS) as [number, number, number, number]
}

/** The wall a run of panels hangs on: a point at its foot, and the way it faces. */
export interface Wall { x: number; z: number; ground: number; nx: number; nz: number }

/** What stands of the tiles of one panel: [across from, across to, up from, up to, how it is], in steps of `PIECE_STEPS`. */
export type Piece = [number, number, number, number, number]

/**
 * Cuts the panels from `first` on into what is left of them. `front` is the plane of the wall they hang on. `word` is
 * the place of a float in one of them (a fascia's name flag); its new place is given back, or nothing if that panel is gone.
 */
export function tearPanels(
  land: NeighborhoodLand, panels: number[], first: number, front: Wall, word?: number, most = Infinity,
): number | undefined {
  const was = panels.splice(first)
  let at = word
  for (let i = 0; i < was.length; i += PANEL_FLOATS) {
    if (word !== undefined && word >= first + i && word < first + i + PANEL_FLOATS) at = undefined
    const one = was.slice(i, i + PANEL_FLOATS), pieces = left(land, one, front)
    for (const p of pieces ?? [undefined]) {
      if (panels.length + PANEL_FLOATS > most) break
      if (at === undefined && word !== undefined && word >= first + i && word < first + i + PANEL_FLOATS) at = panels.length + word - first - i
      panels.push(...one)
      if (!p) continue
      panels[panels.length - 13] = 2 + 2 * (p[0] * PIECE_BASE + p[1]) + p[4]
      panels[panels.length - 9] = p[2] * PIECE_BASE + p[3]
    }
  }
  return at
}

/** The pieces left of one panel, or nothing when it was not reached at all. */
function left(land: NeighborhoodLand, p: readonly number[], front: Wall): Piece[] | undefined {
  const torn = cloth(-p[3]), way = [front.nx, 0, front.nz]
  const hit = (u0: number, u1: number, v0: number, v1: number) => {
    // The box round this part of the panel, a cell to each side of its plane, and back into the wall it is on.
    const low = [0, 0, 0], high = [0, 0, 0]
    const out = (p[0] + p[4] * (u0 + u1 - 1) + p[8] * (v0 + v1 - 1) - front.x) * front.nx + (p[2] + p[6] * (u0 + u1 - 1) + p[10] * (v0 + v1 - 1) - front.z) * front.nz
    for (let a = 0; a < 3; a++) {
      const mid = p[a] + p[4 + a] * (u0 + u1 - 1) + p[8 + a] * (v0 + v1 - 1)
      const half = Math.max(0, Math.abs(p[4 + a]) * (u1 - u0) + Math.abs(p[8 + a]) * (v1 - v0) - 0.25) + Math.abs(p[12 + a])
      const back = torn ? 0 : -way[a] * Math.max(0, out + BEHIND)
      low[a] = Math.floor(mid - half + Math.min(0, back)); high[a] = Math.floor(mid + half + Math.max(0, back))
    }
    if (land.world_trim_edited!(low[0], low[1], low[2], high[0], high[1], high[2])) return true
    // Cloth hangs from the board: where that went, it comes down too.
    if (!torn) return false
    const back = out - 1, at = (a: number) => p[a] + p[4 + a] * (u0 + u1 - 1) + p[8 + a] * (v0 + v1 - 1) - way[a] * back
    const wide = (a: number) => Math.abs(p[4 + a]) * (u1 - u0) + 1
    return Boolean(land.world_trim_edited!(Math.floor(at(0) - wide(0)), Math.floor(front.ground + 32), Math.floor(at(2) - wide(2)),
      Math.floor(at(0) + wide(0)), Math.floor(front.ground + 36), Math.floor(at(2) + wide(2))))
  }
  /** Whether the wall right behind a point was taken out, and not only its pane. */
  const emptied = (x: number, y: number, z: number) => {
    const out = (x - front.x) * front.nx + (z - front.z) * front.nz
    let cut = false
    for (let deep = 1; deep <= BEHIND && (deep <= WALL || !cut); deep++) {
      const a = Math.floor(x - front.nx * (out + deep)), b = Math.floor(y), c = Math.floor(z - front.nz * (out + deep))
      const air = !land.world_kind(a, b, c)
      if (!air && deep <= WALL) return false
      cut ||= air && Boolean(land.world_trim_edited!(a, b, c, a, b, c))
    }
    return cut
  }
  if (!hit(0, 1, 0, 1)) return undefined
  const tiles = (side: number) => Math.min(TILES_MOST, Math.max(1, Math.round(2 * side / TILE)))
  const nu = tiles(Math.hypot(p[4], p[5], p[6])), nv = tiles(Math.hypot(p[8], p[9], p[10]))
  const how = new Uint8Array(nu * nv)
  let any = false
  for (let u = 0; u < nu; u++) {
    if (nv > 1 && !hit(u / nu, (u + 1) / nu, 0, 1)) continue
    for (let v = 0; v < nv; v++) {
      if (!hit(u / nu, (u + 1) / nu, v / nv, (v + 1) / nv)) continue
      any = true
      if (torn) { how[v * nu + u] = GONE; continue }
      const s = (2 * u + 1) / nu - 1, t = (2 * v + 1) / nv - 1
      how[v * nu + u] = emptied(p[0] + p[4] * s + p[8] * t, p[1] + p[5] * s + p[9] * t, p[2] + p[6] * s + p[10] * t) ? GONE : BURST
    }
  }
  if (!any) return undefined
  // Rows of tiles that are alike, each joined to the same row above it.
  const pieces: Piece[] = []
  let open = new Map<string, Piece>()
  // A step over at every edge, so that no line of the wall shows between two pieces.
  const from = (k: number, n: number) => Math.max(0, Math.round(k / n * PIECE_STEPS) - 1), to = (k: number, n: number) => Math.min(PIECE_STEPS, Math.round(k / n * PIECE_STEPS) + 1)
  for (let v = 0; v < nv; v++) {
    const next = new Map<string, Piece>()
    for (let u = 0; u < nu;) {
      const is = how[v * nu + u]
      let end = u + 1
      while (end < nu && how[v * nu + end] === is) end++
      if (is !== GONE) {
        const key = `${u}:${end}:${is}`
        let piece = open.get(key)
        if (piece) piece[3] = to(v + 1, nv)
        else pieces.push(piece = [from(u, nu), to(end, nu), from(v, nv), to(v + 1, nv), is === BURST ? BURST : WHOLE])
        next.set(key, piece)
      }
      u = end
    }
    open = next
  }
  return pieces
}
