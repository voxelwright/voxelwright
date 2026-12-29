import { LEVELS, type Core, type Level, type Landmark, type TileBuffer, type StreamContext } from './context.ts'
import type { BuildingInputs } from '../building-inputs.ts'
import type { LandmarkBox } from './landmark-demand.ts'

// ── A worker's side: it asks the page for tiles over a port the page gives it (`share`) ──
export type Said = { id: number; body?: TileBuffer | null; error?: string }

export interface WorkerPacks {
  heroes?: Landmark[]
  squares?: TileBuffer | null
  kerbs?: TileBuffer | null
  bridges?: TileBuffer | null
  landmarks?: TileBuffer | null
  landmarkBoxes?: LandmarkBox[] | null
  tunnels?: TileBuffer | null
  rules?: TileBuffer | null
  buildingRules?: string
  /** The rules end in a generated city's buildings (#2844): a core that will not take them has no city to show. */
  generated?: boolean
  /** The files the page checked against a rebuilt city's release (building-inputs.ts), by digest; absent in an ordinary city. */
  buildingInputs?: BuildingInputs
  /** Where those stay when `/bay/` is another city's (packs.ts `shelf`), for a worker that has to ask for one again. */
  buildingShelf?: string
  ackPacks?: boolean
}

export function createWorkerPort({ HOLD }: StreamContext, opened: Core[], clampWorkerKeep: (base: readonly number[]) => number[]) {
  let port: MessagePort | null = null, portCame: (p: MessagePort) => void = () => {}
  const portReady = new Promise<MessagePort>((r) => (portCame = r))
  let wasmCame: (m: WebAssembly.Module | null) => void = () => {}
  const wasmReady = new Promise<WebAssembly.Module | null>((r) => (wasmCame = r))
  let wasmResolved = false, initialBuild = 'stock'
  const deliverWasm = (m: WebAssembly.Module | null) => { if (!wasmResolved) { wasmResolved = true; wasmCame(m) } }
  let toldLevels: Level[] = LEVELS, toldKeep = HOLD.keep
  /** The sizes of tile this world is cut in, the finest first. */
  const levels = (): readonly Level[] => toldLevels
  const packs: WorkerPacks = {}
  const waiting = new Map<number, (s: Said) => void>()
  let asks = 0
  if (typeof document === 'undefined' && typeof self !== 'undefined') {
    // The page's first messages to a worker that streams the Bay (`{ wasm }` then `{ tiles, ... }`).
    // These belong to this module alone: the worker's own handler (worker.ts, mover.ts) never sees them,
    // since this listener was added first, when this module was evaluated.
    self.addEventListener('message', (e: MessageEvent) => {
      const told = e.data as (WorkerPacks & { wasm?: WebAssembly.Module | null; build?: string; tiles?: MessagePort; levels?: Level[]; keep?: number[] }) | null
      if (!told) return
      if ('wasm' in told && !told.tiles) {
        e.stopImmediatePropagation()
        initialBuild = told.build ?? 'stock'
        deliverWasm(told.wasm ?? null)
        return
      }
      if (!told.tiles) return
      e.stopImmediatePropagation()
      if ('wasm' in told) deliverWasm(told.wasm ?? null)
      port = told.tiles
      toldLevels = told.levels ?? LEVELS
      toldKeep = clampWorkerKeep(told.keep ?? HOLD.keep)
      packs.ackPacks = Boolean(told.ackPacks)
      packs.heroes = told.heroes; packs.squares = told.squares; packs.kerbs = told.kerbs; packs.bridges = told.bridges
      packs.landmarks = told.landmarks; packs.landmarkBoxes = told.landmarkBoxes; packs.tunnels = told.tunnels; packs.rules = told.rules
      packs.buildingRules = told.buildingRules; packs.generated = told.generated; packs.buildingInputs = told.buildingInputs; packs.buildingShelf = told.buildingShelf
      port.onmessage = (m: MessageEvent<Said | { memory: true } | { ping: number }>) => {
        // Answered at once, whatever this worker is waiting on: the page knows it is there (`silent`).
        if ('ping' in m.data) return port!.postMessage({ pong: m.data.ping })
        if ('memory' in m.data) return port!.postMessage({ memory: opened.reduce((n, c) => n + c.memory.buffer.byteLength, 0) })
        const s = m.data as Said
        waiting.get(s.id)?.(s); waiting.delete(s.id)
      }
      portCame(port)
    })
  }
  /** A tile's bytes in a worker: asked of the page. */
  async function fromPage(level: number, key: string, consumer?: string): Promise<TileBuffer | null> {
    const p = await portReady, id = ++asks
    const s = await new Promise<Said>((r) => { waiting.set(id, r); p.postMessage({ id, level, key, consumer }) })
    if (s.error) throw new Error(s.error)
    return s.body ?? null
  }
  /** One filtered `LND1` landmark pack in a worker: asked of the page on demand (#2509). */
  async function landmarkFromPage(landmark: number, minStep: number): Promise<ArrayBuffer | null> {
    const p = await portReady, id = ++asks
    const s = await new Promise<Said>((r) => { waiting.set(id, r); p.postMessage({ id, landmark, minStep }) })
    if (s.error) throw new Error(s.error)
    return s.body instanceof ArrayBuffer ? s.body : null
  }

  /** The rules the page holds now, in a worker that let its own copy go (packs.ts `releaseWorkerPacks`, #2844). */
  async function rulesFromPage(): Promise<TileBuffer | null> {
    const p = await portReady, id = ++asks
    const s = await new Promise<Said>((r) => { waiting.set(id, r); p.postMessage({ id, rules: true }) })
    if (s.error) throw new Error(s.error)
    return s.body ?? null
  }

  function acknowledgePacks() {
    if (!packs.ackPacks) return
    packs.ackPacks = false
    try { port?.postMessage({ packsApplied: true }) } catch { /* ignore */ }
  }

  return {
    fromPage, landmarkFromPage, rulesFromPage, portReady, wasmReady, levels, packs, acknowledgePacks,
    get initialBuild() { return initialBuild },
    get toldKeep() { return toldKeep },
    setKeep(keep: readonly number[]) { toldKeep = clampWorkerKeep(keep) },
    setLevels(levels: Level[]) { toldLevels = levels },
  }
}

export type WorkerPort = ReturnType<typeof createWorkerPort>
