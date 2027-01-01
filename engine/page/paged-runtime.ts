// One writer in the world worker. Makers provide immutable snapshots. Only
// this core allocates GPU addresses or advances world_rev/last_ack_intent.
import type { CoreBrowserExports } from './core-abi.d.ts'
import { stream, type Edit } from './edits.ts'
import { PagedEffects, type Floor, type FloorImage, type Reaction, type ReactionRequest, type SmokeRegion } from './paged-effects.ts'
import { bulk, evict, fold, footprint, prioritizeRoad, promote, sectorKey, surveyBounds, touches } from './paged-schedule.ts'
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

export interface Write {
  type: 'edit'
  intent: number
  group: number
  edit: Edit
  request?: ReactionRequest
  /** The queued writes this one now stands for, itself first (`fold`). `edit` is all of them. */
  folded?: Write[]
  /** Worker-local time of the first turn that received this impact. */
  arrivedMs?: number
}
export interface RubbleStamp {
  type: 'rubbleStamp'
  box: Edit['box']
  intent: number
  words: Int32Array<ArrayBuffer>
}
export type Command = Drop | Seed | Write | RubbleStamp | { type: 'smoke'; region: SmokeRegion } | { type: 'furniture' } | { type: 'rules'; bytes: Uint8Array<ArrayBuffer> } | { type: 'resetRooms' }

export interface Turn {
  type: 'paged'
  commands: Command[]
  budget: number
  road?: Map<number, number>
  eyeY?: number
  /** Horizontal eye position in cells for ranking held seeds and pre-warming Bay L0 tiles. */
  eye?: readonly [number, number]
  open?: { module?: WebAssembly.Module; levels: number; words: number; furniture: boolean; podium: boolean; fine: boolean; houseQuarters?: number; treeMesh?: boolean; fittings?: boolean; tier?: number }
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
  /** Rubble floors sampled after this turn's writes, and whether more are stale. */
  floors: FloorImage[]
  floorsDue: boolean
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
// No rows: changes no cell, and still acknowledges its own intent.
const NOTHING = Int32Array.of(1, 0)
export class PagedRuntime {
  private readonly effects: PagedEffects
  private commands: Command[] = []
  private prepared?: ReturnType<PagedEffects['prepare']>
  private preparedFor?: Command
  // An arena-full retry reuses the prepared image, even across worker turns.
  private preparedTiming?: { turnStart: number; surveyStart: number; prepareStart: number; preparedAt: number }
  // The head op's survey. It keeps loading between turns, so a slow tile
  // (`need` waits up to 8 s) no longer holds the seeds or the reply.
  private survey?: { cmd: Command; state: 'pending' | 'ready' | 'missing'; settled: Promise<void> }
  /** A turn that has spent this long (ms) stops starting further ops or coarse seeds so arriving blasts post quickly (#2855). */
  static turnMs = 3.5
  /** How long (ms) a turn samples rubble floors. In a real city one costs < 1 ms cached (#2443). */
  static floorMs = 1
  /** How long (ms) a turn waits for the head op's survey before it replies without it. */
  static surveyGraceMs = 30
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
    core.house_quarters(options.houseQuarters ?? 2)
    if (options.podium) core.world_podium(1)
    core.bay_furniture_drawn(options.furniture ? 1 : 0)
    // This core makes the picture's edited sectors again: without this a blast beside a tree or fitting would bring
    // its suppressed cells back round the mesh (#2647).
    if (options.treeMesh) core.tree_trunks_drawn(1)
    if (options.fittings) core.fittings_drawn(1)
    this.effects = new PagedEffects(core)
  }

  /** Whether the op's survey is in: true, false (it failed or timed out), or still 'pending'. */
  private async surveyed(cmd: Command, bounds: Edit['box']): Promise<boolean | 'pending'> {
    let entry = this.survey
    if (entry?.cmd !== cmd) {
      const fresh: NonNullable<PagedRuntime['survey']> = { cmd, state: 'pending', settled: Promise.resolve() }
      fresh.settled = this.load(bounds).then(ok => { fresh.state = ok ? 'ready' : 'missing' }, () => { fresh.state = 'missing' })
      this.survey = entry = fresh
    }
    if (entry.state === 'pending') {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([entry.settled, new Promise<void>(done => { timer = setTimeout(done, PagedRuntime.surveyGraceMs) })])
      clearTimeout(timer)
    }
    if (entry.state === 'pending') return 'pending'
    if (entry.state === 'missing') this.survey = undefined
    return entry.state === 'ready'
  }

  /** What waits in this worker, by kind, and whether its head op is waiting on a survey. */
  get queue() {
    const byType: Record<string, number> = {}
    for (const c of this.commands) byType[c.type] = (byType[c.type] ?? 0) + 1
    return { byType, surveying: this.survey?.state === 'pending', blocked: this.blocked }
  }

  /** Folds the debris queued behind `at` into it, unless its survey or its reactions already hold its own cells. */
  private gather(at: number) {
    const cmd = this.commands[at]
    if (cmd.type !== 'edit' || this.preparedFor === cmd || this.survey?.cmd === cmd) return
    const more = fold(this.commands, at)
    if (!more.length) return
    const all = [...(cmd.folded ?? [{ ...cmd }]), ...more]
    const box: [number, number, number, number, number, number] = [...cmd.edit.box], floors = new Map<string, Floor>()
    for (const { edit: { box: b }, request } of all) {
      for (let a = 0; a < 3; a++) { box[a] = Math.min(box[a], b[a]); box[a + 3] = Math.max(box[a + 3], b[a + 3]) }
      for (const f of request?.floors ?? []) floors.set(`${f.x}/${f.z}/${f.from}`, f)
    }
    cmd.folded = all
    cmd.edit = { words: stream(all.map(w => w.edit)), box }
    cmd.request = { ...cmd.request, floors: [...floors.values()] }
  }

  private mutate(cmd: Write | RubbleStamp, words: Int32Array): number {
    const c = this.core
    try {
      const ptr = c.edits_room(words.length)
      wasmView(Int32Array, c.memory, ptr, words.length).set(words)
      // Packet acknowledgements are consecutive in commit order. The
      // reaction keeps the original submission ID for its page callback.
      const commit = c.paged_stat(5) + 1
      if (cmd.type === 'rubbleStamp') return c.paged_stamp_rubble(commit)
      return cmd.request?.retire ? c.paged_retire(commit, cmd.request.retire) : c.paged_edit(commit, cmd.group)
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
    const started = performance.now()
    const backlog = this.commands.length > 0
    for (const cmd of turn.commands) {
      if (cmd.type === 'edit' && cmd.request?.impact) cmd.arrivedMs = started
      this.commands.push(cmd)
    }
    const release = (d: Drop) => c.paged_drop(d.x, d.y, d.z, d.level)
    evict(this.commands, release)
    // FULL is special. The write has already read its pre-image and the
    // page has relinquished these addresses. Free them for allocation,
    // keeping the logical drops in order after the retry and before re-asks.
    const reclaim = (from: number) => {
      let freed = false
      for (let j = from; j < this.commands.length; j++) {
        const d = this.commands[j]
        if (d.type === 'drop') { release(d); freed = true }
      }
      return freed
    }
    if (!this.blocked && (turn.road?.size || (backlog && turn.eye))) {
      prioritizeRoad(this.commands, turn.road, turn.eyeY ?? 0, backlog ? turn.eye : undefined)
    }
    if (!this.blocked) promote(this.commands)
    this.blocked = false
    const heldBoxes: Edit['box'][] = []
    const delayed = new Set<string>()
    const heldSeeds = new Set<string>()
    const kept: Command[] = []
    let fineHeld = false, coarseHeld = false, opsHeld = false, hadImpact = false, barrier = Infinity, ran = 0, fineRan = 0, coarseRan = 0, fineMs = 0, coarseMs = 0
    // Folding splices the queue but never consumes a blast. Track the command
    // itself instead of scanning the suffix for every seed and trailing write.
    const lastImpact = this.commands.findLast(cmd => cmd.type === 'edit' && cmd.request?.impact)
    let impactPending = !!lastImpact
    const writeBudget = (cmd: Command) =>
      impactPending && !hadImpact && bulk(cmd) ? 2 * PagedRuntime.turnMs : PagedRuntime.turnMs
    const install = (cmd: Seed, budget: number) => {
      const { data, ...key } = cmd
      const at = c.paged_room(data.length)
      if (data.length && !at) throw new Error('Oversized BMD2 seed')
      if (data.length) wasmView(Uint32Array, c.memory, at, data.length).set(data)
      const n = c.paged_install(cmd.x, cmd.y, cmd.z, cmd.level, budget, cmd.provisional)
      if (n === BUDGET) return false
      if (n < 1) rejected.push({ ...key, reason: n })
      else publish(n, cmd)
      return true
    }
    // Only resident L0 sectors answer a read (`Store::kind`); one cell of
    // margin covers neighbours. Bounded by the op's own footprint.
    const settle = (box: Edit['box']) => {
      if (!fineHeld) return
      let n = 0
      for (const s of kept) {
        // Resolve the whole L0 history in order. Leaving a drop behind
        // would evict the replacement we just installed on the next turn.
        if ((s.type === 'seed' || s.type === 'drop') && !s.level && touches(s, box)) {
          if (s.type === 'seed') {
            install(s, 0)
            heldSeeds.delete(sectorKey(s))
          } else {
            release(s)
            delayed.delete(sectorKey(s))
          }
        } else kept[n++] = s
      }
      kept.length = n
    }
    const op = async (cmd: Exclude<Command, Seed | Drop>): Promise<'done' | 'held' | 'blocked'> => {
      if (cmd.type === 'smoke') {
        const { origin: [x, y, z], step, side } = cmd.region, n = step * side
        settle([x, y, z, x + n, y + n, z + n])
        const ready = await this.surveyed(cmd, [x, y, z, x + n, y + n, z + n])
        if (ready === 'pending') return 'held'
        if (!ready) throw new Error('Missing smoke survey')
        samples.push(this.effects.smoke(cmd.region))
      } else if (cmd.type === 'furniture') {
        c.bay_furniture_drawn(1)
        c.paged_invalidate()
      } else if (cmd.type === 'rules') {
        const at = c.bay_room(cmd.bytes.byteLength)
        if (at) {
          wasmView(Uint8Array, c.memory, at, cmd.bytes.byteLength).set(cmd.bytes)
          if (c.world_rules_load() < 0) console.warn('paged: live place rules pack rejected by core')
        }
        c.paged_invalidate()
      } else if (cmd.type === 'resetRooms') {
        this.effects.resetRooms()
      } else if (cmd.type === 'rubbleStamp') {
        // A cold brick keeps every neighbour of the stamped cells.
        settle(cmd.box)
        const ready = await this.surveyed(cmd, cmd.box)
        if (ready === 'pending') return 'held'
        if (!ready) throw new Error('Missing survey for paged rubble stamp ' + cmd.intent)
        const n = this.mutate(cmd, cmd.words)
        if (n === FULL) return 'blocked'
        this.survey = undefined
        if (n === REFUSED) {
          this.lastDelta = 0
          reactions.push({ intent: cmd.intent, refused: true, rooms: [], far: [] })
          return 'done'
        }
        if (n < 0) throw new Error('Rejected paged rubble stamp ' + cmd.intent + ' (' + n + ')')
        publish(n)
        this.lastDelta = c.paged_stat(20) * 4
        const patch = this.lastDelta ? wasmView(Uint32Array, c.memory, c.paged_packet(), this.lastDelta / 4).slice() : undefined
        if (patch) { this.deltaBytes += this.lastDelta; this.deltas++ }
        const damage = patch ? wasmView(Uint32Array, c.memory, c.paged_damage(), c.paged_stat(22)).slice() : undefined
        reactions.push({ intent: cmd.intent, rooms: [], far: [], patch, damage })
      } else {
        let start: number
        if (this.preparedFor !== cmd) {
          const bounds = surveyBounds(cmd.edit.box, cmd.request)
          settle(footprint(cmd))
          const surveyStart = performance.now()
          const ready = await this.surveyed(cmd, bounds)
          if (ready === 'pending') return 'held'
          if (!ready) throw new Error('Missing survey for paged edit ' + cmd.intent)
          const prepareStart = performance.now()
          this.prepared = this.effects.prepare(cmd.edit, cmd.request)
          this.preparedFor = cmd
          start = performance.now()
          if (cmd.request?.impact) this.preparedTiming = { turnStart: started, surveyStart, prepareStart, preparedAt: start }
        } else start = performance.now()
        const prepared = this.prepared!
        const n = this.mutate(cmd, prepared.words)
        if (n === FULL) return 'blocked'
        this.survey = undefined
        const timing = this.preparedTiming
        this.prepared = this.preparedFor = this.preparedTiming = undefined
        if (n === REFUSED) {
          this.effects.discard()
          this.lastDelta = 0
          for (const w of cmd.folded ?? [cmd]) {
            if (w !== (cmd.folded?.[0] ?? cmd)) this.mutate(w, NOTHING)
            reactions.push({ intent: w.intent, refused: true, rooms: [], far: [] })
          }
          return 'done'
        }
        if (n < 0) throw new Error('Rejected paged edit ' + cmd.intent + ' (' + n + ')')
        publish(n)
        this.lastDelta = c.paged_stat(20) * 4
        const patch = this.lastDelta ? wasmView(Uint32Array, c.memory, c.paged_packet(), this.lastDelta / 4).slice() : undefined
        if (patch) { this.deltaBytes += this.lastDelta; this.deltas++ }
        const mutated = performance.now()
        const [first, ...rest] = cmd.folded ?? [cmd]
        const reply = this.effects.commit(first.intent, first.edit, prepared, first.group, first.request)
        if (reply.impact && timing) reply.work = {
          priorTurns: timing.turnStart - (cmd.arrivedMs ?? timing.turnStart),
          beforeImpact: timing.surveyStart - timing.turnStart,
          survey: timing.prepareStart - timing.surveyStart,
          prepare: timing.preparedAt - timing.prepareStart,
          retry: start - timing.preparedAt,
          mutation: mutated - start, effects: performance.now() - mutated, pack: 0,
        }
        reply.patch = patch
        if (patch) reply.damage = wasmView(Uint32Array, c.memory, c.paged_damage(), c.paged_stat(22)).slice()
        reactions.push(reply)
        // Their cells went in with the first. Each still answers for itself.
        for (const w of rest) {
          if (this.mutate(w, NOTHING) < 0) throw new Error('Rejected folded paged edit ' + w.intent)
          reactions.push(this.effects.commit(w.intent, w.edit, prepared, w.group, w.request))
        }
      }
      if (cmd.type === 'smoke') this.survey = undefined
      return 'done'
    }
    for (let i = 0; i < this.commands.length; i++) {
      // Leave the suffix in order once the last blast has spent the slice.
      // Walking it to collect held footprints only delays the completed reply.
      if (hadImpact && !impactPending && PagedRuntime.turnMs > 0 && performance.now() - started >= PagedRuntime.turnMs) {
        barrier = i
        break
      }
      const cmd = this.commands[i]
      if (cmd.type === 'seed') {
        const isFine = cmd.level === 0
        if ((isFine ? fineHeld : coarseHeld) || (delayed.size && delayed.has(sectorKey(cmd)))
          || (isFine && heldBoxes.some(box => touches(cmd, box)))) {
          heldSeeds.add(sectorKey(cmd))
          kept.push(cmd)
          continue
        }
        // Keep L0 and coarse budgets independent so coarse streaming never
        // starves local residency. Once ops are held, the blast cannot
        // progress this turn, so let coarse seeds use their normal budget.
        const yieldCoarseForImpact = !isFine && !hadImpact && !opsHeld && impactPending && Number.isFinite(PagedRuntime.turnMs) && PagedRuntime.turnMs > 0
        const yieldByTime = PagedRuntime.turnMs > 0 && (isFine
          ? (fineRan > 0 && fineMs >= PagedRuntime.turnMs)
          : (coarseRan > 0 && (coarseMs >= PagedRuntime.turnMs * 0.5 || fineMs + coarseMs >= PagedRuntime.turnMs)))
        if (yieldCoarseForImpact || yieldByTime) {
          if (isFine) fineHeld = true
          else coarseHeld = true
          heldSeeds.add(sectorKey(cmd))
          kept.push(cmd)
          continue
        }
        const t0 = performance.now()
        if (!install(cmd, roots.length ? turn.budget : 0)) {
          if (isFine) fineHeld = true
          else coarseHeld = true
          heldSeeds.add(sectorKey(cmd))
          kept.push(cmd)
        } else {
          const dt = performance.now() - t0
          if (isFine) { fineRan++; fineMs += dt }
          else { coarseRan++; coarseMs += dt }
        }
      } else if (cmd.type === 'drop') {
        // Independent releases already ran. Only this sector's new
        // snapshot must wait behind its delayed release, and never let a drop
        // bypass a held earlier seed for the same sector.
        if (heldBoxes.some(box => touches(cmd, box)) || (heldSeeds.size && heldSeeds.has(sectorKey(cmd)))) {
          delayed.add(sectorKey(cmd))
          kept.push(cmd)
          continue
        }
        c.paged_drop(cmd.x, cmd.y, cmd.z, cmd.level)
      } else if ((cmd.type === 'furniture' || cmd.type === 'rules') && (fineHeld || coarseHeld || opsHeld || (ran && performance.now() - started >= PagedRuntime.turnMs))) {
        // Seeds behind a furniture or rules switch were made in the new style.
        barrier = i
        break
      } else if (opsHeld || (!(cmd.type === 'edit' && cmd.request?.impact) && ran
        && performance.now() - started >= writeBudget(cmd)) || (hadImpact && !impactPending)) {
        // The first op of a turn always runs, so writes progress even when
        // seeds spent the time. Allow one extra slice for bulk work ahead
        // of the first blast. Otherwise a second dependency holds the blast
        // across a page round trip even when its survey is ready (#2855).
        opsHeld = true
        if (cmd.type !== 'resetRooms' && cmd.type !== 'furniture' && cmd.type !== 'rules') heldBoxes.push(footprint(cmd))
        kept.push(cmd)
      } else {
        ran++
        this.gather(i)
        let result = await op(cmd)
        if (result === 'blocked' && reclaim(i + 1)) result = await op(cmd)
        if (result === 'blocked') { this.blocked = true; barrier = i; break }
        if (result === 'done' && cmd.type === 'edit' && cmd.request?.impact) {
          hadImpact = true
          if (cmd === lastImpact) impactPending = false
        }
        if (result === 'held') {
          opsHeld = true
          if (cmd.type !== 'resetRooms' && cmd.type !== 'furniture' && cmd.type !== 'rules') heldBoxes.push(footprint(cmd))
          kept.push(cmd)
        }
      }
    }
    this.commands = barrier < this.commands.length ? kept.concat(this.commands.slice(barrier)) : kept
    // Keep cascade reductions and stale floor refreshes off blast turns and off turns that
    // already spent `turnMs` so arriving impacts post without waiting on housekeeping (#2443, #2855).
    const overBudget = (ran > 0 || fineRan > 0 || coarseRan > 0) && performance.now() - started >= PagedRuntime.turnMs
    const deferHousekeeping = hadImpact || overBudget || this.commands.some(c => c.type === 'edit' && c.request?.impact)
    if (!this.blocked && !deferHousekeeping && c.paged_stat(3)) {
      const n = c.paged_advance(4)
      if (n === FULL) this.blocked = true
      else if (n < 0) throw new Error('Invalid paged cascade')
      else publish(n)
    }
    const deferFloors = deferHousekeeping || (PagedRuntime.turnMs > 0 && performance.now() - started >= PagedRuntime.turnMs)
    const floors = deferFloors ? [] : this.effects.takeFloors(PagedRuntime.floorMs)
    const packStart = hadImpact ? performance.now() : 0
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
    if (hadImpact) {
      const pack = performance.now() - packStart
      for (const reply of reactions) if (reply.work) reply.work.pack = pack
    }
    return { roots: Int32Array.from(roots), ranges, data, rejected, reactions, samples, floors, floorsDue: this.effects.floorsDue, blocked: this.blocked,
      remaining: this.commands.length, stats: Array.from({ length: 22 }, (_, i) => c.paged_stat(i)), bytes: c.memory.buffer.byteLength,
      deltaBytes: this.deltaBytes, deltas: this.deltas, lastDelta: this.lastDelta }
  }
}
