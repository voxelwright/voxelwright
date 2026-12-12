// Shared helpers for addressing WebAssembly linear memory safely from JS/TS (#398).
// Wasm `i32` exports arrive in JS as signed 32-bit integers, so pointers above 2 GiB
// are negative unless converted with `>>> 0`. Passing `ptr` as an argument to `wasmView`
// also ensures any memory-growing export is evaluated before `memory.buffer` is read.

/** Converts a signed wasm `i32` pointer to an unsigned 32-bit byte offset. */
export const wasmPtr = (ptr: number): number => ptr >>> 0

// Match bay.rs before cloning the optional road graph into any worker.
export const MAX_MARK_BYTES = 128 << 20

interface MarksCore {
  memory: WebAssembly.Memory
  bay_marks_room?(bytes: number): number
  bay_room(bytes: number): number
  bay_marks(): number
}

/** A legacy core only needs the small coverage file. A current core can
 * decline the full graph without trapping or overwriting the held marks. */
export function installMarks(core: MarksCore, bytes: Uint8Array, coverage = false): boolean {
  if (bytes.byteLength > MAX_MARK_BYTES || (!coverage && !core.bay_marks_room)) return false
  const ptr = core.bay_marks_room ? core.bay_marks_room(bytes.byteLength) : core.bay_room(bytes.byteLength)
  if (core.bay_marks_room && !ptr) return false
  wasmView(Uint8Array, core.memory, ptr, bytes.byteLength).set(bytes)
  return core.bay_marks() >= 0
}

interface FinishCore {
  memory: WebAssembly.Memory
  bay_marks_room?(bytes: number): number
  bay_road_finish?(): number
}

/** Keep installation independent of field refreshes. A successful import
 * bumps the survey epoch. Back off on memory pressure, including on a
 * stationary camera, and start fresh for a replacement core or graph. */
export function roadFinishInstaller(graph: () => Uint8Array | null) {
  const states = new WeakMap<WebAssembly.Memory, { bytes: Uint8Array; due: number; delay: number }>()
  return (core: FinishCore, now: number) => {
    const bytes = graph()
    if (!bytes || !core.bay_marks_room || !core.bay_road_finish) return
    let state = states.get(core.memory)
    if (state?.bytes !== bytes) {
      state = { bytes, due: now, delay: 500 }
      states.set(core.memory, state)
    }
    if (now < state.due) return
    state.due = Infinity
    if (bytes.length < 12 || bytes.length % 4 || bytes.length > MAX_MARK_BYTES) return
    const ptr = core.bay_marks_room(bytes.length)
    if (ptr) wasmView(Uint8Array, core.memory, ptr, bytes.length).set(bytes)
    const result = ptr ? core.bay_road_finish() : -2
    if (result === -2) {
      state.due = now + state.delay
      state.delay = Math.min(15000, state.delay * 2)
    } else if (result === -3) console.warn('Road profile index limit exceeded, using base survey')
    else if (result < 0) console.warn('Could not decode road relief')
  }
}

/** Creates a typed-array view into `memory.buffer` at unsigned offset `ptr >>> 0`. */
export const wasmView = <T extends ArrayBufferView>(
  Ctor: new (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
  memory: WebAssembly.Memory,
  ptr: number,
  length: number,
): T => new Ctor(memory.buffer, ptr >>> 0, length)

import type { Edit } from './edits.ts'

// Older movers understand the walk-in edit but cannot report which cuts
// survive phone eviction. Negotiate the actual record understood by told.ts.
export const DISPLAY_CUT = 17
export interface DisplayCore {
  world_retire_edits?(groupCount: number): void
  world_display_cut_tag?(): number
  world_edit_walk_in?(after: number, group: number): void
  bodies_replay_display_blast?(x: number, y: number, z: number, radius: number, progress: number): number
  world_display_hit_limit?(): number
  bodies_display_status?(): number
  bodies_display_progress?(x: number, y: number, z: number, radius: number, previous: number): number
}
export function supportsDisplayCuts(core: DisplayCore): boolean {
  return !!core.world_retire_edits && (core.world_edit_walk_in?.length ?? 0) >= 2 && !!core.bodies_replay_display_blast && !!core.bodies_display_status && !!core.bodies_display_progress &&
    (core.world_display_hit_limit?.() ?? 0) > 0 &&
    core.world_display_cut_tag?.() === DISPLAY_CUT
}

export interface CoreEditSink {
  readonly memory: WebAssembly.Memory
  edits_room(words: number): number
  world_edit(after: number): void
  world_edit_walk_in?(after: number, group: number): void
  world_edit_transient?(after: number, group: number): void
  world_retire_edits?(groupCount: number): void
}

/**
 * Copies packed edit words into `core`'s edit buffer and applies them.
 * Calls `edits_room` before reading `core.memory.buffer` (via `wasmView`) so WASM memory growth
 * cannot leave a detached `ArrayBuffer` behind (#129, #515).
 */
export function writeCoreEdits(core: CoreEditSink, words: Int32Array, after = -1, group?: number, walkInShell = false): void {
  const room = core.edits_room(words.length)
  wasmView(Int32Array, core.memory, room, words.length).set(words)
  // The original walk-in export took no arguments and always appended.
  // On rollback, preserve the edit order even without the shell role.
  if (walkInShell) {
    if (core.world_edit_walk_in?.length) core.world_edit_walk_in(after, group ?? 0)
    else core.world_edit(after)
  } else if (group !== undefined && core.world_edit_transient && core.world_retire_edits) core.world_edit_transient(after, group)
  else core.world_edit(after)
}

/** Use the same edit roles in live play and on a replacement main-thread core. */
export function writeWorldEdit(core: CoreEditSink, edit: Edit): void {
  writeCoreEdits(core, edit.words, -1, edit.walkInGroup ?? edit.transient?.id, edit.walkInShell)
}

/** Both slices of words are sorted, first group IDs, then original mover serials. */
export function retireCoreEdits(core: CoreEditSink, words: Int32Array, groupCount: number): void {
  if (!core.world_retire_edits || !words.length) return
  const room = core.edits_room(words.length)
  wasmView(Int32Array, core.memory, room, words.length).set(words)
  core.world_retire_edits(groupCount)
}

interface TransferableArrayBuffer extends ArrayBuffer {
  readonly detached?: boolean
  transfer?(newByteLength?: number): ArrayBuffer
}

/**
 * Synchronously frees an exclusively-owned, dead `ArrayBuffer`'s native backing store via ES2024 `transfer(0)`
 * without waiting for V8 GC (#544). Safe no-op on null, detached, SharedArrayBuffer, or pre-ES2024 runtimes.
 */
export function releaseBuffer(buf: ArrayBufferLike | null | undefined): void {
  if (!(buf instanceof ArrayBuffer)) return
  const t = buf as TransferableArrayBuffer
  if (!t.detached && typeof t.transfer === 'function') {
    try { t.transfer(0) } catch {}
  }
}
