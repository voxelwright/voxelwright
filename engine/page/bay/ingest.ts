import { HELD, streamHeld } from '../stream-probe.ts'
import { wasmView } from '../wasm.ts'
import type { Core, TileBuffer } from './context.ts'
import { isCookedBay } from './storage.ts'

/** Has a core take a pack. False where there is none to take: a tile that is all sea. */
export function take(core: Core, body: TileBuffer | null, mode?: 'staged'): boolean {
  if (!body || !body.byteLength) return false
  const bytes = new Uint8Array(body)
  // The core's memory moves when it grows: ask for the room first, then look at the memory.
  const at = core.bay_room(bytes.length)
  wasmView(Uint8Array, core.memory, at, bytes.length).set(bytes)
  const loaded = mode === 'staged' ? core.bay_load_staged() : core.bay_load()
  if (loaded < 0) throw new Error('a tile this core does not read')
  return true
}

export function createIngestQueue() {
  /** Main-thread tile-ingest pacing queue: runs paced `bay_load()` calls in a post-frame macrotask with >= 16 ms spacing so tile decoding never stacks inside the rAF callback ahead of WebGPU submission. */
  const MAIN_TAKE_MIN_GAP_MS = 16
  const yieldAfterFrame = (): Promise<void> => new Promise<void>((r) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(r, 0))
    else setTimeout(r, 0)
  })
  let mainTakeChain: Promise<void> = Promise.resolve()
  let lastMainTakeAt = -1e9
  function scheduleMainTake(core: Core, body: TileBuffer | null, pace: boolean, stillWanted: () => boolean, mode?: 'staged'): Promise<boolean> {
    if (!pace || !body || !body.byteLength) return Promise.resolve(stillWanted() ? take(core, body, mode) : false)
    let out = false
    const next = mainTakeChain.then(async () => {
      if (!stillWanted()) return
      // Always yield past the current/next rAF callback so `bay_load()` executes after `frame()` submits GPU commands.
      await yieldAfterFrame()
      if (!stillWanted()) return
      // Cooked `BAYC` tiles ingest in < 0.5 ms so they need no 16 ms inter-tile throttle; keep spacing for raw `BAY1` fallback.
      if (!isCookedBay(body)) {
        const wait = MAIN_TAKE_MIN_GAP_MS - (performance.now() - lastMainTakeAt)
        if (wait > 0) await new Promise<void>((r) => setTimeout(r, Math.ceil(wait)))
        if (!stillWanted()) return
      }
      const t0 = performance.now()
      out = take(core, body, mode)
      lastMainTakeAt = performance.now()
      streamHeld(HELD['bay take'], lastMainTakeAt - t0)
    })
    mainTakeChain = next.catch(() => {})
    return next.then(() => out)
  }

  return { scheduleMainTake }
}
