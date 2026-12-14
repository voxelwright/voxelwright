// #1763. One World owns one receiver. The makers keep using the world's edit
// log. They transfer either a seed or absolute dirty records for a held L0.
import type { CoreBrowserExports } from './core-abi.d.ts'
import type { Edit } from './edits.ts'
import type { QualityTier } from './perf-mode.ts'
import type { SectorUploadRing } from './sector-upload.ts'
import { wasmView } from './wasm.ts'
import { Level, READY, STALE_FLYING } from './world-slots.ts'

const MiB = 1 << 20
const tierMiB = { min: 96, med: 192, high: 384, ultra: 768 }
const FULL = -4
const BUDGET = -5
const ASYNC_BRICKS = 32

// openGpu requests the adapter's two buffer limits. Keep the smaller device
// limit on every open (including device loss) and use one existing binding.
export function pagedBudget(limits: Pick<GPUSupportedLimits, 'maxBufferSize' | 'maxStorageBufferBindingSize' | 'maxStorageBuffersPerShaderStage'>,
  tier: QualityTier, constrained: boolean, requested?: number): number {
  if (limits.maxStorageBuffersPerShaderStage < 8) throw new Error('The SF renderer requires eight storage bindings')
  const cap = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize, (constrained ? 112 : 1024) * MiB)
  const wanted = requested ?? (constrained ? 112 : tierMiB[tier])
  const mb = Math.floor(Math.min(wanted, cap / MiB))
  if (mb < 1 || !Number.isFinite(mb)) throw new Error('Insufficient paged storage')
  return mb
}

export interface BrickAsk {
  /** Local 10 cm cells, upper bound exclusive. A reload includes the edited
   * footprint so independently arriving coarse columns cannot undo it. */
  box: Edit['box']
  snapshot: boolean
}

export function brickAsks(level: Level, sx: number, sz: number, y0: number, y1: number,
  reach: readonly Edit[], pending: ReadonlyMap<number, Edit['box']>, pad: number, reseed?: ReadonlySet<number>): (BrickAsk | null)[] | undefined {
  if (level.index !== 0 || (!pending.size && !reach.length)) return
  const asks: (BrickAsk | null)[] = []
  for (let sy = y0; sy <= y1; sy++) {
    const slot = level.slot(sx, sy, sz)
    const dirty = level.holds(sx, sy, sz) ? pending.get(slot) : undefined
    const snapshot = !dirty || level.state[slot] !== STALE_FLYING
      || !!level.provisional[slot] || !!level.previousCore?.[slot] || !!reseed?.has(slot)
    let x0 = 64, ly = 64, z0 = 64, x1 = 0, hy = 0, z1 = 0
    // A replacement forgets prior coverage. Include both the surviving edit
    // log and removed edits that no longer have a place in that log.
    for (let i = dirty ? -1 : 0; i < (snapshot ? reach.length : 0); i++) {
      const b = i < 0 ? dirty! : reach[i].box
      const low = b[1] - sy * 64 - pad, high = b[4] - sy * 64 + 2 * pad
      if (high <= 0 || low >= 64) continue
      x0 = Math.min(x0, b[0] - sx * 64); x1 = Math.max(x1, b[3] - sx * 64)
      ly = Math.min(ly, low); hy = Math.max(hy, high)
      z0 = Math.min(z0, b[2] - sz * 64); z1 = Math.max(z1, b[5] - sz * 64)
    }
    asks.push(x0 < x1 && ly < hy && z0 < z1 ? {
      box: [Math.max(0, x0), Math.max(0, ly), Math.max(0, z0), Math.min(64, x1), Math.min(64, hy), Math.min(64, z1)],
      snapshot,
    } : null)
  }
  return asks
}

// A fully resident edit is reduced through the paged hierarchy. If it
// straddles the edge of the fine box, keep the normal coarse seed requests.
export function residentChain(levels: readonly Level[], b: Edit['box'], pad: number): boolean {
  for (let i = 0; i <= 5 && i < levels.length; i++) {
    const l = levels[i], size = 64 << i
    const x0 = Math.floor(b[0] / size), y0 = Math.floor((b[1] - pad) / size), z0 = Math.floor(b[2] / size)
    const x1 = Math.floor((b[3] - 1) / size), y1 = Math.floor((b[4] + 2 * pad - 1) / size), z1 = Math.floor((b[5] - 1) / size)
    if (!l.holds(x0, y0, z0) || !l.holds(x1, y1, z1)) return false
    for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      const slot = l.slot(x, y, z)
      if (l.state[slot] < READY || l.provisional[slot] || l.previousCore?.[slot]) return false
    }
  }
  return true
}

// No valid top word has both the uniform tag and all the reserved bits.
const NOT_COPIED = 0xffffffff
type Handoff = { next: BrickPages; roots: Uint32Array[]; ready: boolean }

export class BrickPages {
  private handoff?: Handoff
  private cancelReload?: () => void
  private readonly core: CoreBrowserExports
  readonly module: WebAssembly.Module
  readonly signature: number
  private readonly levels: readonly Level[]
  private deltaBytes = 0
  private deltas = 0
  private uploaded = 0
  private lastDelta = 0
  private needsFlush = true
  // A malformed or out-of-sequence local answer needs an authoritative
  // replacement, even if that slot still displays an older valid tree.
  readonly reseed = new Set<number>()

  // Studio can install a new core while the street and its receiver are
  // released. Validate the same contract there without retaining the pool.
  static open(module: WebAssembly.Module, words: number, expected?: number) {
    const core = new WebAssembly.Instance(module).exports as unknown as CoreBrowserExports
    if (!core.paged_open?.(words)) throw new Error('Cannot open the paged brick pool with this core')
    const signature = core.paged_signature?.()
    if (signature === undefined || (expected !== undefined && signature !== expected)
      || !core.paged_snapshot || !core.paged_stale || !core.paged_encode || !core.paged_packet || !core.paged_room
      || !core.paged_install || !core.paged_drop || !core.paged_invalidate || !core.paged_advance || !core.paged_changes
      || !core.paged_flush || !core.paged_uploads || !core.paged_stat) {
      throw new Error('The new core uses a different paged brick format. Reload the page to switch.')
    }
    return { core, signature }
  }

  constructor(module: WebAssembly.Module, words: number, levels: readonly Level[], expected?: number) {
    this.module = module
    const { core, signature } = BrickPages.open(module, words, expected)
    this.core = core
    this.signature = signature
    this.levels = levels
  }

  private replacement(module: WebAssembly.Module, words: number): Handoff {
    const next = new BrickPages(module, words, this.levels, this.signature)
    return { next, roots: this.levels.map(l => new Uint32Array(l.state.length).fill(NOT_COPIED)), ready: false }
  }

  private copySector({ next, roots }: Handoff, l: Level, slot: number) {
    if (l.state[slot] < READY || roots[l.index][slot] !== NOT_COPIED) return
    const k = slot * 3, x = l.key[k], y = l.key[k + 1], z = l.key[k + 2]
    const src = this.core, dst = next.core
    const n = src.paged_snapshot(x, y, z, l.index)
    if (!n) {
      if (l.at[slot] >= 0) throw new Error('Missing paged sector during core reload')
      return // provisional air outside the active set
    }
    const ptr = dst.paged_room(n)
    if (!ptr) throw new Error('Paged sector too large to transfer')
    wasmView(Uint32Array, dst.memory, ptr, n).set(wasmView(Uint32Array, src.memory, src.paged_packet(), n))
    if (dst.paged_install(x, y, z, l.index, 0) !== 1) throw new Error('The new core could not retain the paged street')
    roots[l.index][slot] = wasmView(Uint32Array, dst.memory, dst.paged_changes(), 7)[4]
  }

  readyFor(module: WebAssembly.Module): boolean {
    return module === this.module || (this.handoff?.next.module === module && this.handoff.ready)
  }

  // Keep rendering while copying the old picture through BMD2 in short
  // slices. A moved or rewritten slot gives back its candidate address
  // immediately, even if the old address is reused before the next slice.
  async prepareReload(module: WebAssembly.Module, words: number, signal: AbortSignal) {
    signal.throwIfAborted()
    if (module === this.module) return
    const handoff = this.replacement(module, words)
    this.cancelReload?.()
    this.handoff = handoff
    // A waiting request's abort listener must not pin a displaced Wasm
    // instance while Studio tries another build.
    const clear = this.cancelReload = () => {
      signal.removeEventListener('abort', clear)
      if (this.handoff === handoff) {
        this.handoff = undefined
        this.cancelReload = undefined
      }
    }
    signal.addEventListener('abort', clear, { once: true })
    let start = performance.now()
    try {
      for (const l of this.levels) for (let slot = 0; slot < l.state.length; slot++) {
        this.copySector(handoff, l, slot)
        if (performance.now() - start < 6) continue
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        signal.throwIfAborted()
        // A provisional Studio attempt can borrow the candidate slot.
        // Only its successful publication cancels the realm request.
        if (this.handoff !== handoff) return
        start = performance.now()
      }
      handoff.ready = true
    } catch (error) {
      clear()
      throw error
    }
  }

  private forgetCopy(l: Level, slot: number) {
    const handoff = this.handoff
    if (!handoff || handoff.roots[l.index][slot] === NOT_COPIED) return
    const k = slot * 3
    handoff.next.core.paged_drop(l.key[k], l.key[k + 1], l.key[k + 2], l.index)
    handoff.roots[l.index][slot] = NOT_COPIED
  }

  // Reconcile changed slots before any maker switches. A portal must
  // finish both transfers before either side publishes a different root.
  stageRebind(module: WebAssembly.Module, words: number): () => BrickPages {
    if (this.module === module) return () => this
    const handoff = this.handoff?.next.module === module ? this.handoff : this.replacement(module, words)
    const { next, roots } = handoff
    for (const l of this.levels) for (let i = 0; i < l.state.length; i++) this.copySector(handoff, l, i)
    if (next.core.paged_stat(6) !== this.core.paged_stat(6)) throw new Error('Incomplete paged core handoff')
    return () => {
      this.cancelReload?.()
      for (const l of this.levels) {
        for (let i = 0; i < l.at.length; i++) {
          const root = roots[l.index][i]
          if (root === NOT_COPIED) continue
          l.top[i] = root
          if (l.at[i] >= 0) l.at[i] = root
        }
        l.dirty = true
      }
      return next
    }
  }

  rebind(module: WebAssembly.Module, words: number): BrickPages {
    return this.stageRebind(module, words)()
  }

  get stats() {
    const c = this.core
    return {
      committedBytes: c.paged_stat(0) * 4, slotBytes: c.paged_stat(1) * 4, hits: c.paged_stat(2),
      pending: c.paged_stat(3), revision: c.paged_stat(4), sectors: c.paged_stat(6),
      derived: [7, 8, 9, 10, 11].map(n => c.paged_stat(n)),
      directoryBytes: (c.paged_stat(12) + c.paged_stat(16)) * 4, brickBytes: c.paged_stat(13) * 4,
      attrBytes: c.paged_stat(14) * 4, sideBytes: (c.paged_stat(15) + c.paged_stat(17)) * 4,
      deltaBytes: this.deltaBytes, deltas: this.deltas, lastDelta: this.lastDelta,
      uploaded: this.uploaded, shadowWasmBytes: c.memory.buffer.byteLength,
    }
  }

  get words(): number { return this.core.paged_stat(0) }
  get stagedBytes(): number { return this.core.paged_stat(18) * 4 }

  // The primary sector was accepted by Level.awaits. Derived parents retain
  // their own request state, including any independent seed already in flight.
  private publish(n: number, provisional?: number) {
    const c = this.core
    const changes = wasmView(Int32Array, c.memory, c.paged_changes(), n * 7)
    for (let i = 0; i < changes.length; i += 7) {
      const l = this.levels[changes[i + 3]]
      const x = changes[i], y = changes[i + 1], z = changes[i + 2]
      if (!l.holds(x, y, z)) throw new Error('Paged update outside the resident box')
      const slot = l.slot(x, y, z), word = changes[i + 4] >>> 0
      if (this.handoff) this.forgetCopy(l, slot)
      l.at[slot] = changes[i + 6] ? word : -1
      l.size[slot] = changes[i + 6]
      if (i === 0 && provisional !== undefined) l.publish(slot, word, changes[i + 5], provisional)
      else {
        // A dirty region from a new child cannot certify the rest of an
        // old-build parent. Only that parent's own seed may clear the bit.
        const old = l.previousCore?.[slot]
        l.show(slot, word, changes[i + 5])
        if (old) l.previousCore![slot] = old
      }
      l.statsDirty = true
    }
    this.needsFlush = true
  }

  install(level: number, x: number, y: number, z: number, data: Uint32Array, from: number, n: number, provisional: number,
    limitWords = 0): 'installed' | 'full' | 'rejected' | 'deferred' {
    const c = this.core
    const at = c.paged_room(n)
    let count = 0
    if (from + n <= data.length && (n === 0 || at)) {
      if (n) wasmView(Uint32Array, c.memory, at, n).set(data.subarray(from, from + n))
      count = c.paged_install(x, y, z, level, limitWords)
    }
    if (count === FULL) return 'full'
    if (count === BUDGET) return 'deferred'
    const slot = this.levels[level].slot(x, y, z)
    if (count < 1) {
      if (level === 0) this.reseed.add(slot)
      return 'rejected'
    }
    if (level === 0) this.reseed.delete(slot)
    this.publish(count, provisional)
    if (n > 1 && data[from + 9] === 0) {
      this.deltas++
      this.lastDelta = 4 * n
      this.deltaBytes += this.lastDelta
    }
    return 'installed'
  }

  drop(level: Level, slot: number): boolean {
    if (this.handoff) this.forgetCopy(level, slot)
    if (level.index === 0) this.reseed.delete(slot)
    const ptr = slot * 3
    return this.core.paged_drop(level.key[ptr], level.key[ptr + 1], level.key[ptr + 2], level.index) !== 0
  }

  invalidateSources() {
    this.reseed.clear()
    this.core.paged_invalidate()
  }

  stale(level: number, x: number, y: number, z: number) {
    this.core.paged_stale(x, y, z, level)
  }

  advance(): boolean {
    const count = this.core.paged_advance(ASYNC_BRICKS)
    if (count === FULL) return false
    if (count < 0) throw new Error('Invalid cascade update')
    if (count) this.publish(count)
    return true
  }

  flush(ring: SectorUploadRing, pool: GPUBuffer): number {
    if (!this.needsFlush) return 0
    const c = this.core
    const count = c.paged_flush()
    const list = wasmView(Uint32Array, c.memory, c.paged_uploads(), count * 3)
    const words = new Uint32Array(c.memory.buffer)
    let bytes = 0
    for (let i = 0; i < list.length; i += 3) bytes += ring.stage(pool, list[i], words, list[i + 1] >>> 2, list[i + 2])
    this.needsFlush = false
    this.uploaded += bytes
    return bytes
  }
}
