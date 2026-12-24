// A bus route's roads as far as they are loaded (#958): for each piece of a route, its roads that are loaded and where
// along the piece each begins (a road not loaded counts 1000 cells). street.ts busSpawn looked every piece's road keys
// up in the street's Map twice a second, about 4 to 6 ms of a frame on a ROG Ally; a piece's roads are kept here and
// laid again only when one of its own keys is loaded or dropped.

export interface Span<R> { readonly r: R; readonly s0: number; readonly i: number }
/** A piece's loaded roads in order, and how long the whole piece is (`end`). */
export interface Laid<R> { readonly here: readonly Span<R>[]; readonly end: number }

/** A road not loaded counts this long along its piece. */
export const UNLOADED_LEN = 1000

export function createRouteSpans<P extends { readonly keys: readonly string[] }, R extends { readonly len: number }>(road: (key: string) => R | undefined) {
  const laid = new Map<P, Laid<R>>()
  const piecesOf = new Map<string, P[]>()
  const known = new WeakSet<P>()
  const count = { lookups: 0 }
  return {
    count,
    /** A piece's loaded roads, laid again only after one of its keys changed. */
    of(p: P): Laid<R> {
      let l = laid.get(p)
      if (l) return l
      if (!known.has(p)) {
        known.add(p)
        for (const key of p.keys) { let list = piecesOf.get(key); if (!list) piecesOf.set(key, list = []); if (list[list.length - 1] !== p) list.push(p) }
      }
      let s0 = 0
      const here: Span<R>[] = []
      for (let i = 0; i < p.keys.length; i++) {
        count.lookups++
        const r = road(p.keys[i])
        if (!r) { s0 += UNLOADED_LEN; continue }
        here.push({ r, s0, i })
        s0 += r.len
      }
      laid.set(p, l = { here, end: s0 })
      return l
    },
    /** Lays the pieces that are not laid, in order, at most `keys` of their roads in one call (one piece at the least); true when all are. */
    lay(pieces: readonly P[], keys: number): boolean {
      if (laid.size >= pieces.length) return true
      let done = 0
      for (const p of pieces) {
        if (laid.has(p)) continue
        if (done && done + p.keys.length > keys) return false
        done += p.keys.length
        this.of(p)
      }
      return true
    },
    /** A road was loaded, replaced or dropped: the pieces that name it are laid again when next asked. */
    changed(key: string) {
      const list = piecesOf.get(key)
      if (list) for (const p of list) laid.delete(p)
    },
  }
}
