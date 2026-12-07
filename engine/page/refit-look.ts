// A worn look made again after damage (#584, living.ts `remeshPiece`), its faces made off the page's thread (#704).
// A crash clips a car's fine skin (skin-clip.ts) and the look is made again from the clipped cells: a car's fine look
// is a million cells or more, and its square faces (fine.ts `thing`) took 17 to 22 ms on the page's thread each time,
// inside the mover's answer (one part of what G3 lane P4 found holding the thread as `mover (living)`; most of that was a
// spawned car's `wear` and crashes' dents). The smoother (streetfaces.ts) makes both the square faces and the smooth ones
// from the same cells, so the piece keeps the faces it had until they come, a few frames later. Where no smoother takes
// the ask, the size changed (the faces it has would not fit), or the smoother never answers, square faces are made here.
import type { Born } from './told.ts'

export interface RefitPiece { born: Born; skin?: Uint16Array }
/** Faces a look already has, by its cells and size (main.ts `lookFaces`). */
export type CachedLook = { faces: Born['faces']; smooth?: Born['smooth']; cells: number } | undefined

export interface RefitDeps {
  cached(kinds: Uint16Array, size: [number, number, number]): CachedLook
  /** Puts faces on the piece (pieces.ts `refit`). */
  refit(piece: RefitPiece, faces: Born['faces'], smooth?: Born['smooth']): void
  /** Square faces on this thread (fine.ts `thing`). */
  thing(kinds: Uint16Array, size: [number, number, number]): Born
  /**
   * Asks the smoother for `born`'s faces and smooth words (main.ts `smoothen`, `smoothing`): null where it did not take
   * the ask. Whatever is pushed to `waiting` is refitted when they come; `onDrop` runs if they never will (the ask timed
   * out, the smoother answered nothing or was let go).
   */
  smoothen(kinds: Uint16Array, size: [number, number, number], born: Born, surface?: Uint32Array, onDrop?: () => void): { waiting: RefitPiece[] } | null
  /** `?refitnow=1`: square faces on this thread at once, as before #704. */
  now?: boolean
}

/** Gives `piece` the look of `kinds` in `size`. Returns whether this thread made square faces (the old way). */
export function refitLook(piece: RefitPiece, kinds: Uint16Array, size: readonly [number, number, number], surface: Uint32Array | undefined, d: RefitDeps): boolean {
  const sizeTuple: [number, number, number] = [size[0], size[1], size[2]]
  const was = piece.born.size, sameSize = was[0] === size[0] && was[1] === size[1] && was[2] === size[2]
  const cached = d.cached(kinds, sizeTuple)
  piece.born.size = sizeTuple
  piece.skin = kinds
  if (cached?.smooth) {
    piece.born.cells = cached.cells
    d.refit(piece, cached.faces, cached.smooth)
    return false
  }
  const fresh = (faces: Born['faces']): Born => ({ ...piece.born, size: sizeTuple, com: [...piece.born.com], low: [...piece.born.low], faces })
  const square = () => {
    const quick = d.thing(kinds, sizeTuple)
    piece.born.cells = quick.cells
    d.refit(piece, quick.faces, undefined)
    return quick
  }
  if (!d.now && sameSize) {
    // If the smoother never answers, the piece is given square faces here then, as long as it still wears these cells.
    const asked = d.smoothen(kinds, sizeTuple, fresh(piece.born.faces), surface, () => { if (piece.skin === kinds) square() })
    if (asked) { asked.waiting.push(piece); return false }
  }
  const quick = square()
  d.smoothen(kinds, sizeTuple, fresh(quick.faces), surface)?.waiting.push(piece)
  return true
}
