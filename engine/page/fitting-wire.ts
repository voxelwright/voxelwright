// The wire of architectural fittings (#2647), shared by the maker that answers a tile (worker.ts), the page's store
// (fittings.ts) and the solver's news of falls (physics-bridge.ts). No imports, so none of them loads another's weight.

export const FITTING_STRIDE = 16 // fittings.rs FittingWire, i32 words
/** Cells a side. One request answers one tile. */
export const FITTING_TILE = 250
/** fittings.rs `Sort`. */
export const SORT = { Awning: 1, Fascia: 2, Blade: 3, FireEscape: 4, Railing: 5, Bracket: 6, Plant: 7 } as const
export type FittingSort = keyof typeof SORT
const sorts = Object.keys(SORT) as FittingSort[]
const proxies = ['None', 'Enclosed', 'SolverOnly'] as const
export const LIT = 1, FALLEN = 2

export type FittingAsk = { kind: 'fittings'; id: number; x: number; z: number; size: number }
/** `text` is the tile's pool of UTF-8 lettering. Records point into it by byte offset and length. */
export type FittingAnswer = { kind: 'fittings'; id: number } & (
  | { words: Int32Array<ArrayBuffer>; text: Uint8Array<ArrayBuffer> }
  | { unavailable: true } | { lacking: true } | { failed: string }
)

const decoder = new TextDecoder()
/** A record's lettering, or an empty string. A range outside the pool is a broken tile and throws. */
export function fittingText(words: Int32Array, text: Uint8Array, index: number): string {
  const at = words[index * FITTING_STRIDE + 10], length = words[index * FITTING_STRIDE + 11]
  if (!length) return ''
  if (at < 0 || length < 0 || at + length > text.length) throw new RangeError('FittingWire text')
  return decoder.decode(text.subarray(at, at + length))
}

/** One record in cells and turns. Positions divide exactly by 32 in f64, whatever the city coordinate. */
export function fittingWire(words: Int32Array, text: Uint8Array, index = 0) {
  const i = index * FITTING_STRIDE
  if (!Number.isInteger(index) || i < 0 || i + FITTING_STRIDE > words.length) throw new RangeError('FittingWire index')
  const low = (w: number) => (w << 16) >> 16, high = (w: number) => w >> 16
  const meta = words[i + 1], flags = meta >>> 24
  return {
    id: words[i] >>> 0,
    sort: sorts[(meta & 255) - 1], form: (meta >>> 8) & 255, proxy: proxies[(meta >>> 16) & 255],
    lit: (flags & LIT) !== 0, fallen: (flags & FALLEN) !== 0,
    x: words[i + 2] / 32, y: words[i + 3] / 32, z: words[i + 4] / 32,
    yawTurns: (words[i + 5] & 65535) / 65536, mirrored: (words[i + 5] & 65536) !== 0,
    width: low(words[i + 6]) / 4, height: high(words[i + 6]) / 4, out: low(words[i + 7]) / 4,
    mass: words[i + 7] >>> 16,
    kinds: [words[i + 8] & 65535, words[i + 8] >>> 16, words[i + 9] & 65535] as const,
    anchor: [low(words[i + 12]), high(words[i + 12]), low(words[i + 13]), high(words[i + 13])] as const,
    text: fittingText(words, text, index), seed: words[i + 14] >>> 0,
  }
}

/** Who has a shop, as its board says it. `bg` and `ink` are a chain's own colours, where it is one. */
export interface Tenant { readonly name: string; readonly bg?: string; readonly ink?: string }

/**
 * Names for the boards of shops that a building made from rules has to let (#2580). The building hangs a board over each
 * with a trade on it. The page knows who the city's directory has there, and writes that name on the same board.
 */
export const tenantBoards = {
  boards: new Map<string, { x: number; y: number; z: number; tenant: Tenant }>(),
  revision: 0,
  /** A board's place in cells, to 40 cm: no two boards are that near, and the page's sum is not the core's to the last bit. */
  near(x: number, y: number, z: number) {
    const [i, k] = [Math.round(x / 4), Math.round(z / 4)]
    for (let di = -1; di <= 1; di++) for (let dk = -1; dk <= 1; dk++) {
      const board = this.boards.get(`${i + di},${k + dk}`)
      if (board && Math.hypot(board.x - x, board.y - y, board.z - z) < 1.5) return board
    }
  },
  of(x: number, y: number, z: number): Tenant | undefined { return this.near(x, y, z)?.tenant },
  let(x: number, y: number, z: number, tenant: Tenant): void {
    const old = this.near(x, y, z)
    if (old && old.tenant.name === tenant.name && old.tenant.bg === tenant.bg && old.tenant.ink === tenant.ink) return
    if (old) old.tenant = tenant
    else this.boards.set(`${Math.round(x / 4)},${Math.round(z / 4)}`, { x, y, z, tenant })
    this.revision++
  },
  clear(): void {
    if (!this.boards.size) return
    this.boards.clear()
    this.revision++
  },
}

/** Set in `how` where what fell is a fitting (bodies/fittings.rs), and `what` is then its id, not a kind of furniture. */
const FELL_FITTING = 1 << 8
/** The most falls remembered. The oldest are forgotten first. */
const MOST_FALLS = 4096

/**
 * Fittings the solver has brought down. Only the solver knows of a fall, and the makers that list a tile do not, so the
 * page remembers it for as long as a tile might be listed again. Their bodies are drawn as moving pieces.
 */
export const fallenFittings = {
  ids: new Set<number>(),
  revision: 0,
  /** Whether what fell is a fitting. Its `what` is then no kind of furniture. */
  owns(fall: { readonly how: number }): boolean { return (fall.how & FELL_FITTING) !== 0 },
  /** Takes the solver's news of a fall. Returns whether it was a fitting's, which is then nobody else's. */
  felled(fall: { readonly what: number; readonly how: number }): boolean {
    if (!this.owns(fall)) return false
    const id = fall.what >>> 0
    if (!this.ids.has(id)) {
      if (this.ids.size >= MOST_FALLS) this.ids.delete(this.ids.values().next().value!)
      this.ids.add(id)
      this.revision++
    }
    return true
  },
}
