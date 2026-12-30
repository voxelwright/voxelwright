// The slots of one of the world's boxes (#140, #1685) and the only code that moves a slot between its states. A box is
// a fixed number of slots held in packed typed arrays (`state`, `key`, `at`, `size`, `asked`, `high`, `provisional`,
// `top`); a sector's slot is its place in the world wrapped round the box. world.ts decides which sectors to want,
// asks makers for them and owns the pool of words their trees live in; this file owns what each slot is:
//
//   MISSING ─queue→ QUEUED ─dispatch(id)→ FLYING ─publish→ READY ─invalidate→ STALE ─dispatch(id)→ STALE_FLYING ─publish→ READY
//
// An answer is taken into a slot only while `awaits(slot, id)`: a reply to any older ask (the slot was evicted and
// reused, edited, rolled back, or remade by another build) is stale and never lands. `abandon` hands a slot whose ask
// will not be taken back to the plan; `vacate` empties a slot whose sector left the box. Allocation of pool words is
// not here: the world attaches a tree (`at`, `size`) and then publishes, so allocation and publication stay apart.
// Every transition takes numbers and returns a boolean: nothing allocates on the hot path.

/** A slot: nothing wanted yet, asked for but not sent, being made, made, made but changed since (wanted again), changed and being made again. */
export const MISSING = 0, QUEUED = 1, FLYING = 2, READY = 3, STALE = 4, STALE_FLYING = 5
/** The same states as one object, for a module that keeps its own constants for hot loops (world.ts). */
export const SLOT = Object.freeze({ MISSING, QUEUED, FLYING, READY, STALE, STALE_FLYING } as const)

/** `a` modulo `n`, never negative. */
export const mod = (a: number, n: number) => ((a % n) + n) % n

export class Level {
  /** The box's low corner, in this level's sectors. */
  origin: [number, number, number] = [NaN, NaN, NaN]
  state: Uint8Array
  /** Only during a live core swap. Each set bit marks a resident slot from the previous build. */
  previousCore: Uint8Array | null = null
  /** Which sector each slot holds: three numbers a slot. */
  key: Int32Array
  /** Where each slot's tree is in the pool and how long, or -1. */
  at: Int32Array
  size: Int32Array
  /** The number of the ask each slot was last sent to be made by: an answer to an older one is not taken. */
  asked: Int32Array
  /** How high each slot's contents reach in its sector, in cells: 0 for air, 64 for a full one. */
  high: Uint8Array
  /** Provisional READY marker (0 = authoritative, 1 = far/unseen skip, 2 = lacking tile) excluded from breadcrumb parking (#1655). */
  provisional: Uint8Array
  /**
   * What the shader reads: a word a slot (0 air, the top bit and a kind for all one kind, else where its tree is),
   * then two words of mask for each 4 x 4 x 4 slots, then how high the contents of each column of slots reach
   * (in this level's cells, from the world's zero), then the same for each 4 x 4 columns.
   */
  top: Uint32Array<ArrayBuffer>
  dirty = true
  // Independent inclusive ranges in top: slot pointers, occupancy masks,
  // column roofs and 4x4 roof maxima. Never join across the gaps between them.
  readonly topLow = new Int32Array(4).fill(0x7fffffff)
  readonly topHigh = new Int32Array(4).fill(-1)
  readonly dirtyColumns: Uint8Array
  readonly madeHeights: Int32Array
  readonly openColumns: Uint8Array
  private touch(section: number, word: number) {
    this.topLow[section] = Math.min(this.topLow[section], word)
    this.topHigh[section] = Math.max(this.topHigh[section], word)
  }
  /** Whether this level's cached slot/word stats need recomputing (#330). */
  statsDirty = true
  ready = 0
  wanted: number
  flying = 0
  stale = 0
  words = 0
  isWhole = false
  /** The height nothing in the box stands above, in the finest cells: a ray over it and rising has nothing more to meet here. */
  roof = -1e9
  /** The same for each quarter of the box round the eye's own sector (which is in all four): -x -z, +x -z, -x +z, +x +z. */
  roofs = [-1e9, -1e9, -1e9, -1e9]
  /** Clamped eye sector `(sx, sy, sz)` for which `roofs` and `whole` were last computed (#2580). */
  roofEyeSx = NaN
  roofEyeSy = NaN
  roofEyeSz = NaN
  /** The part of the box that is whole: low and high corners in this level's sectors (high exclusive). Empty when low equals high. */
  whole: { low: [number, number, number]; high: [number, number, number] } = { low: [0, 0, 0], high: [0, 0, 0] }
  /**
   * The box's low corner (sectors) as it stood when `top` was last written to the GPU, or null before it is placed
   * (#1616): what the march's whole-box reach is told (march/globals.ts), so it never pairs one frame's origin with
   * another frame's words.
   */
  topOrigin: [number, number, number] | null = null
  /** Whether any of the box's sectors was unmade at the last upload (#1616): its `roof` and `roofs` are then only of what is made. */
  unmade = false
  readonly index: number
  readonly grid: readonly [number, number, number]
  private readonly gx: number
  private readonly gy: number
  private readonly gz: number
  private readonly slots: number
  private readonly pow2: boolean
  private readonly maskX: number
  private readonly maskY: number
  private readonly maskZ: number
  private readonly shiftX: number
  private readonly shiftXZ: number
  constructor(index: number, grid: readonly [number, number, number]) {
    this.index = index
    this.grid = grid
    const gx = grid[0], gy = grid[1], gz = grid[2]
    this.gx = gx; this.gy = gy; this.gz = gz
    const slots = gx * gy * gz
    this.slots = slots
    const isPow2 = (n: number) => n > 0 && (n & (n - 1)) === 0
    this.pow2 = isPow2(gx) && isPow2(gy) && isPow2(gz)
    this.maskX = gx - 1; this.maskY = gy - 1; this.maskZ = gz - 1
    this.shiftX = this.pow2 ? Math.clz32(1) - Math.clz32(gx) : 0
    this.shiftXZ = this.pow2 ? this.shiftX + (Math.clz32(1) - Math.clz32(gz)) : 0
    this.wanted = slots
    this.state = new Uint8Array(slots)
    this.key = new Int32Array(slots * 3)
    this.at = new Int32Array(slots).fill(-1)
    this.size = new Int32Array(slots)
    this.asked = new Int32Array(slots)
    this.high = new Uint8Array(slots)
    this.provisional = new Uint8Array(slots)
    this.dirtyColumns = new Uint8Array(gx * gz)
    this.madeHeights = new Int32Array(gx * gz)
    this.openColumns = new Uint8Array(gx * gz)
    this.top = new Uint32Array(slots + (slots / 64) * 2 + gx * gz + (gx * gz) / 16)
  }
  slot(sx: number, sy: number, sz: number): number {
    if (this.pow2) return (sx & this.maskX) | ((sz & this.maskZ) << this.shiftX) | ((sy & this.maskY) << this.shiftXZ)
    return mod(sx, this.gx) + this.gx * (mod(sz, this.gz) + this.gz * mod(sy, this.gy))
  }
  /** True when every sector in the half-open box `[x0..x1) × [y0..y1) × [z0..z1)` is `>= READY`, with zero allocations. */
  allReady(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): boolean {
    const state = this.state
    if (this.pow2) {
      const mx = this.maskX, my = this.maskY, mz = this.maskZ, sx = this.shiftX, sxz = this.shiftXZ
      for (let y = y0; y < y1; y++) {
        const yOff = (y & my) << sxz
        for (let z = z0; z < z1; z++) {
          const yzOff = yOff | ((z & mz) << sx)
          for (let x = x0; x < x1; x++) {
            if (state[yzOff | (x & mx)] < READY) return false
          }
        }
      }
      return true
    }
    const gx = this.gx, gy = this.gy, gz = this.gz
    for (let y = y0; y < y1; y++) {
      const wy = mod(y, gy) * gz
      for (let z = z0; z < z1; z++) {
        const base = (wy + mod(z, gz)) * gx
        for (let x = x0; x < x1; x++) {
          if (state[base + mod(x, gx)] < READY) return false
        }
      }
    }
    return true
  }
  holds(sx: number, sy: number, sz: number): boolean {
    const o = this.origin
    return sx >= o[0] && sx < o[0] + this.gx && sy >= o[1] && sy < o[1] + this.gy && sz >= o[2] && sz < o[2] + this.gz
  }
  /** Sets what the shader reads for a slot, and how high its contents reach in it. */
  show(slot: number, word: number, high: number) {
    const gx = this.gx, gz = this.gz, slots = this.slots
    if (this.previousCore) this.previousCore[slot] = 0
    this.top[slot] = word
    this.high[slot] = high
    let wx: number, wz: number, wy: number
    if (this.pow2) {
      wx = slot & this.maskX
      wz = (slot >>> this.shiftX) & this.maskZ
      wy = slot >>> this.shiftXZ
    } else {
      wx = slot % gx
      wz = Math.floor(slot / gx) % gz
      wy = Math.floor(slot / (gx * gz))
    }
    const mask = slots + 2 * ((wx >> 2) + (gx >> 2) * ((wz >> 2) + (gz >> 2) * (wy >> 2)))
    const bit = (wx & 3) + 4 * (wz & 3) + 16 * (wy & 3)
    if (word) this.top[mask + (bit >> 5)] |= 1 << (bit & 31)
    else this.top[mask + (bit >> 5)] &= ~(1 << (bit & 31))
    const column = wx + gx * wz, columns = slots + slots / 32
    this.dirtyColumns[column] = 1
    this.touch(0, slot)
    this.touch(1, mask + (bit >> 5))
    this.touch(2, columns + column)
    this.touch(3, columns + gx * gz + (wx >> 2) + (gx >> 2) * (wz >> 2))
    this.dirty = true
  }

  /** Wanted and listed in a plan: MISSING becomes QUEUED. */
  queue(slot: number): boolean {
    if (this.state[slot] !== MISSING) return false
    this.state[slot] = QUEUED
    return true
  }
  /** Unlisted from the plan before it was sent (a turn burst dropped its ask): QUEUED becomes MISSING. */
  unqueue(slot: number): boolean {
    if (this.state[slot] !== QUEUED) return false
    this.state[slot] = MISSING
    return true
  }
  /** A new plan: every slot listed in the last one and not sent is unlisted (QUEUED becomes MISSING). */
  unqueueAll(): boolean {
    const st = this.state
    let changed = false
    for (let i = 0; i < st.length; i++) if (st[i] === QUEUED) { st[i] = MISSING; changed = true }
    return changed
  }
  /** Sent to a maker as ask `id`: QUEUED becomes FLYING, STALE becomes STALE_FLYING. False for a slot in any other state. */
  dispatch(slot: number, id: number): boolean {
    const s = this.state[slot]
    if (s === QUEUED) this.state[slot] = FLYING
    else if (s === STALE) this.state[slot] = STALE_FLYING
    else return false
    this.asked[slot] = id
    return true
  }
  /** Claims a MISSING slot for an answer already made (a staged look-ahead column) as ask `id`. */
  claim(slot: number, id: number): boolean {
    if (this.state[slot] !== MISSING) return false
    this.state[slot] = FLYING
    this.asked[slot] = id
    return true
  }
  /**
   * Whether an answer to ask `id` may be taken into `slot`: only while the slot is still being made by that very ask.
   * Any reply to an older ask (the slot was evicted, reused, edited, rolled back or remade by another build) is stale.
   */
  awaits(slot: number, id: number): boolean {
    const s = this.state[slot]
    return (s === FLYING || s === STALE_FLYING) && this.asked[slot] === id
  }
  /**
   * The ask a slot waited on will not be taken (its maker was lost, its tile lacked, the pool was full, its dispatch
   * failed): FLYING becomes MISSING, STALE_FLYING becomes STALE, so the next plan asks again. False if it was not waiting.
   */
  abandon(slot: number): boolean {
    const s = this.state[slot]
    if (s === FLYING) this.state[slot] = MISSING
    else if (s === STALE_FLYING) this.state[slot] = STALE
    else return false
    return true
  }
  /** Rolls back a dispatch of ask `id` that never reached a maker: as `abandon`, and the slot forgets the ask. */
  undispatch(slot: number, id: number): boolean {
    if (this.asked[slot] !== id || !this.abandon(slot)) return false
    this.asked[slot] = 0
    return true
  }
  /**
   * What a slot holds or is being made of is out of date (an edit reached it, a new build makes the world): READY
   * becomes STALE (shown until remade), FLYING becomes MISSING and STALE_FLYING becomes STALE (the answer coming is old).
   */
  invalidate(slot: number): boolean {
    if (this.state[slot] === READY) { this.state[slot] = STALE; return true }
    return this.abandon(slot)
  }
  /** Every slot forgets what it was being made by, as after a portal trade: being made or listed becomes wanted again. */
  forgetAsks(): void {
    const st = this.state
    for (let i = 0; i < st.length; i++) {
      if (st[i] === FLYING || st[i] === QUEUED) st[i] = MISSING
      else if (st[i] === STALE_FLYING) st[i] = STALE
      this.asked[i] = 0
    }
  }
  /**
   * Publishes a made sector: READY, `provisional` (0 authoritative, 1 skipped as far or unseen, 2 made lacking a tile),
   * and what the shader reads. The pool range (`at`, `size`) is the caller's to have set or cleared first.
   */
  publish(slot: number, word: number, high: number, provisional: number): void {
    this.state[slot] = READY
    this.provisional[slot] = provisional
    this.show(slot, word, high)
  }
  /**
   * Restores a sector parked when it left the box (a breadcrumb, #1617) into its slot as it was: its tree at `at`
   * (`size` words, or -1 for air or one kind), READY with no ask, showing `word` and `high` again.
   */
  restore(slot: number, at: number, size: number, word: number, high: number): void {
    this.at[slot] = at
    this.size[slot] = size
    this.asked[slot] = 0
    this.publish(slot, word, high, 0)
  }
  /** Empties a slot (its tree, if any, already detached by the caller): MISSING, and the shader reads nothing there. */
  vacate(slot: number): void {
    const made = this.state[slot] >= READY
    this.state[slot] = MISSING
    this.provisional[slot] = 0
    this.statsDirty = true
    if (made || this.top[slot] || this.previousCore?.[slot]) this.show(slot, 0, 0)
  }
}
