// One FIFO in the world worker. Makers provide immutable snapshots. Only
// this core allocates GPU addresses or advances world_rev/last_ack_intent.
import type { CoreBrowserExports } from './core-abi.d.ts'
import type { Edit } from './edits.ts'
import { PagedEffects, surveyBounds, type Reaction, type ReactionRequest, type SmokeRegion } from './paged-effects.ts'
import { wasmView } from './wasm.ts'

export interface Seed {
  type: 'seed'
  level: number
  x: number
  y: number
  z: number
  ask: number
  provisional: number
  data: Uint32Array<ArrayBuffer>
}

export interface Drop {
  type: 'drop'
  level: number
  x: number
  y: number
  z: number
}

interface Write {
  type: 'edit'
  intent: number
  group: number
  edit: Edit
  request?: ReactionRequest
}
interface RubbleStamp {
  type: 'rubbleStamp'
  box: Edit['box']
  intent: number
  words: Int32Array<ArrayBuffer>
}
export type Command = Drop | Seed | Write | RubbleStamp | { type: 'smoke'; region: SmokeRegion } | { type: 'furniture' } | { type: 'resetRooms' }

export interface Turn {
  type: 'paged'
  commands: Command[]
  budget: number
  open?: { module?: WebAssembly.Module; levels: number; words: number; furniture: boolean; podium: boolean; fine: boolean }
}

export interface Result {
  // [x, y, z, level, root, high, size, ask (-1 for derived), provisional]
  roots: Int32Array<ArrayBuffer>
  // Paired destination word + length, in order in the packed data.
  ranges: Uint32Array<ArrayBuffer>
  data: Uint32Array<ArrayBuffer>
  rejected: (Omit<Seed, 'data'> & { reason: number })[]
  reactions: Reaction[]
  samples: Uint8Array<ArrayBuffer>[]
  blocked: boolean
  remaining: number
  stats: number[]
  bytes: number
  deltaBytes: number
  deltas: number
  lastDelta: number
}

export type Load = (box: Edit['box']) => Promise<boolean>

const FULL = -4, BUDGET = -5, REFUSED = -6
export class PagedRuntime {
  private readonly effects: PagedEffects
  private commands: Command[] = []
  private prepared?: ReturnType<PagedEffects['prepare']>
  private prepareMs = 0
  private deltaBytes = 0
  private deltas = 0
  private lastDelta = 0
  private blocked = false

  private readonly core: CoreBrowserExports
  private readonly load: Load

  constructor(core: CoreBrowserExports, options: NonNullable<Turn['open']>, load: Load) {
    this.core = core
    this.load = load
    if (!core.paged_open(options.words)) throw new Error('Cannot open the paged brick pool')
    core.paged_levels(options.levels)
    core.fine_cells(options.fine ? 1 : 0)
    if (options.podium) core.world_podium(1)
    core.bay_furniture_drawn(options.furniture ? 1 : 0)
    this.effects = new PagedEffects(core)
  }

  // Free evicted addresses ahead of a blocked allocation. Scan backwards
  // so a pending seed *before* its drop cannot resurrect that sector, and
  // a new ask for the same key *after* the drop still runs in order.
  private releaseEvictions() {
    if (!this.commands.some(c => c.type === 'drop')) return false
    const dropped = new Set<string>()
    this.commands.reverse()
    this.commands = this.commands.filter(c => {
      if (c.type !== 'drop' && c.type !== 'seed') return true
      const key = [c.x, c.y, c.z, c.level].join(',')
      if (c.type === 'seed') return !dropped.has(key)
      dropped.add(key)
      this.core.paged_drop(c.x, c.y, c.z, c.level)
      return false
    }).reverse()
    return true
  }

  private mutate(cmd: Write | RubbleStamp, words: Int32Array): number {
    const c = this.core
    try {
      const ptr = c.edits_room(words.length)
      wasmView(Int32Array, c.memory, ptr, words.length).set(words)
      if (cmd.type === 'rubbleStamp') return c.paged_stamp_rubble(cmd.intent)
      return cmd.request?.retire ? c.paged_retire(cmd.intent, cmd.request.retire) : c.paged_edit(cmd.intent, cmd.group)
    } finally {
      // A trap can leave INSTANCE borrowed. Preserve the original error in that case.
      try { c.edits_room(0) } catch {}
    }
  }

  async run(turn: Turn): Promise<Result> {
    const c = this.core
    const roots: number[] = [], reactions: Reaction[] = [], rejected: Result['rejected'] = []
    const samples: Result['samples'] = []
    const publish = (count: number, seed?: Seed) => {
      if (!count) return
      const at = c.paged_changes()
      const words = wasmView(Int32Array, c.memory, at, 7 * count)
      for (let i = 0; i < words.length; i += 7) {
        roots.push(words[i], words[i + 1], words[i + 2], words[i + 3], words[i + 4], words[i + 5], words[i + 6],
          !i && seed ? seed.ask : -1, !i && seed ? seed.provisional : 0)
      }
    }
    // An allocation failure keeps its prepared intent at the front. Let
    // releases through to make room, without reordering two writes.
    for (const cmd of turn.commands) this.commands.push(cmd)
    if (this.blocked) this.releaseEvictions()
    this.blocked = false
    let taken = 0
    for (; taken < this.commands.length; taken++) {
      const cmd = this.commands[taken]
      if (cmd.type === 'drop') {
        c.paged_drop(cmd.x, cmd.y, cmd.z, cmd.level)
      } else if (cmd.type === 'seed') {
        const { data, ...key } = cmd
        const at = c.paged_room(data.length)
        if (data.length && !at) throw new Error('Oversized BMD2 seed')
        if (data.length) wasmView(Uint32Array, c.memory, at, data.length).set(data)
        const n = c.paged_install(cmd.x, cmd.y, cmd.z, cmd.level, roots.length ? turn.budget : 0, cmd.provisional)
        if (n === BUDGET) break
        if (n < 1) rejected.push({ ...key, reason: n })
        else publish(n, cmd)
      } else if (cmd.type === 'smoke') {
        const { origin: [x, y, z], step, side } = cmd.region, n = step * side
        if (!await this.load([x, y, z, x + n, y + n, z + n])) throw new Error('Missing smoke survey')
        samples.push(this.effects.smoke(cmd.region))
      } else if (cmd.type === 'furniture') {
        c.bay_furniture_drawn(1)
        c.paged_invalidate()
      } else if (cmd.type === 'resetRooms') {
        this.effects.resetRooms()
      } else if (cmd.type === 'rubbleStamp') {
        // A cold brick keeps every neighbour of the stamped cells.
        if (!await this.load(cmd.box)) throw new Error('Missing survey for paged rubble stamp ' + cmd.intent)
        const n = this.mutate(cmd, cmd.words)
        if (n === FULL) { this.blocked = true; break }
        if (n === REFUSED) {
          this.lastDelta = 0
          reactions.push({ intent: cmd.intent, refused: true, rooms: [], far: [], floors: [] })
          continue
        }
        if (n < 0) throw new Error('Rejected paged rubble stamp ' + cmd.intent + ' (' + n + ')')
        publish(n)
        this.lastDelta = c.paged_stat(20) * 4
        const patch = this.lastDelta ? wasmView(Uint32Array, c.memory, c.paged_packet(), this.lastDelta / 4).slice() : undefined
        if (patch) { this.deltaBytes += this.lastDelta; this.deltas++ }
        const damage = patch ? wasmView(Uint32Array, c.memory, c.paged_damage(), c.paged_stat(22)).slice() : undefined
        reactions.push({ intent: cmd.intent, rooms: [], far: [], floors: [], patch, damage })
      } else {
        if (!this.prepared) {
          if (!await this.load(surveyBounds(cmd.edit.box, cmd.request))) throw new Error('Missing survey for paged edit ' + cmd.intent)
          const start = performance.now()
          this.prepared = this.effects.prepare(cmd.edit, cmd.request)
          this.prepareMs = performance.now() - start
        }
        const start = performance.now()
        const n = this.mutate(cmd, this.prepared.words)
        if (n === FULL) { this.blocked = true; break }
        if (n === REFUSED) {
          this.effects.discard()
          this.lastDelta = 0
          reactions.push({ intent: cmd.intent, refused: true, rooms: [], far: [], floors: [] })
          this.prepared = undefined
          continue
        }
        if (n < 0) throw new Error('Rejected paged edit ' + cmd.intent + ' (' + n + ')')
        publish(n)
        this.lastDelta = c.paged_stat(20) * 4
        const patch = this.lastDelta ? wasmView(Uint32Array, c.memory, c.paged_packet(), this.lastDelta / 4).slice() : undefined
        if (patch) { this.deltaBytes += this.lastDelta; this.deltas++ }
        const mutated = performance.now()
        const reply = this.effects.commit(cmd.intent, cmd.edit, this.prepared, cmd.group, cmd.request)
        if (reply.impact) reply.work = { prepare: this.prepareMs, mutation: mutated - start, effects: performance.now() - mutated }
        reply.patch = patch
        if (patch) reply.damage = wasmView(Uint32Array, c.memory, c.paged_damage(), c.paged_stat(22)).slice()
        reactions.push(reply)
        this.prepared = undefined
      }
    }
    this.commands.splice(0, taken)
    if (!this.blocked && c.paged_stat(3)) {
      const n = c.paged_advance(32)
      if (n === FULL) this.blocked = true
      else if (n < 0) throw new Error('Invalid paged cascade')
      else publish(n)
    }
    // A release in the same turn can already cover this retry. The
    // waiting write or cascade remains at the head of its queue.
    if (this.blocked && this.releaseEvictions()) this.blocked = false
    const count = c.paged_flush()
    const list = wasmView(Uint32Array, c.memory, c.paged_uploads(), count * 3)
    const ranges = new Uint32Array(count * 2)
    let size = 0
    for (let i = 0; i < count; i++) {
      ranges[2 * i] = list[i * 3]
      size += ranges[2 * i + 1] = list[i * 3 + 2]
    }
    const data = new Uint32Array(size)
    const source = new Uint32Array(c.memory.buffer)
    for (let i = 0, at = 0; i < count; i++) {
      const from = list[3 * i + 1] >>> 2, n = list[3 * i + 2]
      data.set(source.subarray(from, from + n), at)
      at += n
    }
    return { roots: Int32Array.from(roots), ranges, data, rejected, reactions, samples, blocked: this.blocked,
      remaining: this.commands.length, stats: Array.from({ length: 22 }, (_, i) => c.paged_stat(i)), bytes: c.memory.buffer.byteLength,
      deltaBytes: this.deltaBytes, deltas: this.deltas, lastDelta: this.lastDelta }
  }
}
