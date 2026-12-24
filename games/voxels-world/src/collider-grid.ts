/**
 * What stands or lies on the pavement for whoever walks, found by place (#2590). Every walker near the player asks for the
 * push of these several times a frame, and each question went through all of the city's: here it opens the cells it
 * touches. They come in the order they were set down, as a Map gives them: each push starts from where the last one left off.
 */
import type { PropSolid } from '../../../engine/page/neighborhood-props.ts'

/** A thing that is stood in the way. It stays at its `pos` for as long as it is registered (its height may change). */
export interface Placed { readonly pos: readonly number[] }
export interface Shape { cos: number; sin: number; solids: readonly (PropSolid & { across?: number })[] }
export interface Collider extends Shape { readonly piece: Placed; /** Its turn: in the order they were set down. */ readonly turn: number }

/** The side of a cell (cells of the world): a table with its chairs lies in one or two. */
const SIDE = 64
const keyOf = (i: number, j: number) => i * 0x4000000 + j

export class ColliderGrid {
  /** Colliders looked at, for the check that this does not grow with the city. */
  looked = 0
  private readonly all = new Map<Placed, Collider & { cells: number[] }>()
  private readonly cells = new Map<number, Collider[]>()
  private turns = 0

  get size() { return this.all.size }

  set(piece: Placed, shape: Shape) {
    // (Set again it keeps its turn, as in a Map.)
    const was = this.all.get(piece)
    if (was) this.leave(was)
    let reach = 0
    for (const s of shape.solids) reach = Math.max(reach, Math.abs(s.across ?? 0) + s.halfWidth + s.halfDepth)
    const cells: number[] = [], own = { ...shape, piece, turn: was?.turn ?? this.turns++, cells }, [x, , z] = piece.pos
    for (let i = Math.floor((x - reach) / SIDE); i <= Math.floor((x + reach) / SIDE); i++) for (let j = Math.floor((z - reach) / SIDE); j <= Math.floor((z + reach) / SIDE); j++) {
      const key = keyOf(i, j)
      let list = this.cells.get(key)
      if (!list) this.cells.set(key, list = [])
      let at = list.length
      while (at && list[at - 1]!.turn > own.turn) at--
      list.splice(at, 0, own)
      cells.push(key)
    }
    this.all.set(piece, own)
  }

  delete(piece: Placed) {
    const was = this.all.get(piece)
    if (!was) return false
    this.leave(was)
    return this.all.delete(piece)
  }

  private leave(own: Collider & { cells: number[] }) {
    for (const key of own.cells) {
      const list = this.cells.get(key)!
      list.splice(list.indexOf(own), 1)
      if (!list.length) this.cells.delete(key)
    }
  }

  /** Writes into `out` what may be within `radius` of a place and has its turn after `after`, in turn, and returns how many. */
  near(x: number, z: number, radius: number, after: number, out: Collider[]): number {
    const i0 = Math.floor((x - radius) / SIDE), i1 = Math.floor((x + radius) / SIDE), j0 = Math.floor((z - radius) / SIDE), j1 = Math.floor((z + radius) / SIDE)
    let n = 0
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const list = this.cells.get(keyOf(i, j))
      if (!list) continue
      for (let k = 0; k < list.length; k++) {
        const own = list[k]!
        this.looked++
        if (own.turn <= after) continue
        let at = n
        while (at && out[at - 1]!.turn > own.turn) at--
        if (at && out[at - 1] === own) continue // (It is in two of the cells.)
        for (let m = n; m > at; m--) out[m] = out[m - 1]!
        out[at] = own
        n++
      }
    }
    return n
  }
}
