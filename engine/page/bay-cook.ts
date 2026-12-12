// Pre-cooks raw `BAY1` Bay tiles into flat `BAYC` binary packs off the page thread (#903):
// runs ground/roof/canopy/sidewalk/fixture repair and CSR patch indexing once per fetched tile
// so the main thread, mover worker, and all sector workers ingest cooked packs in < 0.5 ms.
import { STYLE_C } from './style.ts'
import { releaseBuffer, wasmView } from './wasm.ts'

interface CookCore {
  memory: WebAssembly.Memory
  bay_room(bytes: number): number
  bay_bridges?(): number
  bay_cook(stripWires: number): number
  bay_cooked(): number
  bay_style?(on: number): void
}

/** `style`: the page's Style C flag (#1057): the cook reads walls by it, so a cooked pack carries its walls. */
type CookAsk = { id: number; buf: ArrayBuffer; stripWires: boolean; style?: boolean }
type CookBridges = { bridges: ArrayBuffer | null }
type CookMsg = { wasm: WebAssembly.Module | null } | CookBridges | CookAsk

const worker = self as unknown as Worker
const sharedWasm = new URLSearchParams(globalThis.location?.search ?? '').get('wasm') === '1'
let wasmCame: (m: WebAssembly.Module | null) => void = () => {}
let wasmResolved = false
const wasmReady = sharedWasm ? new Promise<WebAssembly.Module | null>((r) => (wasmCame = r)) : Promise.resolve(null)
const deliverWasm = (m: WebAssembly.Module | null) => {
  if (!wasmResolved) {
    wasmResolved = true
    wasmCame(m)
  }
}

async function openCore(): Promise<CookCore> {
  const mod = await wasmReady
  if (mod) return (await WebAssembly.instantiate(mod, {})).exports as unknown as CookCore
  const url = new URL('./core.wasm', import.meta.url).href
  if (typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      return (await WebAssembly.instantiateStreaming(fetch(url), {})).instance.exports as unknown as CookCore
    } catch {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`${url}: ${res.status}`)
      return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports as unknown as CookCore
    }
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports as unknown as CookCore
}

let corePromise: Promise<CookCore> | null = null
const getCore = (): Promise<CookCore> => (corePromise ??= openCore())
let queue: Promise<void> = Promise.resolve()

async function handle(ask: CookAsk): Promise<void> {
  const { id, buf, stripWires, style = STYLE_C } = ask
  let transferredBack = false
  try {
    const core = await getCore()
    core.bay_style?.(style ? 1 : 0)
    const bytes = new Uint8Array(buf)
    // Ask for room first, then read memory.buffer (growing linear memory detaches old views).
    const at = core.bay_room(bytes.length)
    wasmView(Uint8Array, core.memory, at, bytes.length).set(bytes)
    const cookedLen = core.bay_cook(stripWires ? 1 : 0)
    if (cookedLen < 0) {
      // Return original buffer untouched so main/worker `bay_load` surfaces the exact invalid-tile error & telemetry.
      transferredBack = true
      worker.postMessage({ id, invalid: true, buf }, [buf])
      return
    }
    const ptr = core.bay_cooked()
    const out = wasmView(Uint8Array, core.memory, ptr, cookedLen).slice()
    worker.postMessage({ id, cooked: out.buffer }, [out.buffer])
  } catch (err) {
    if (!transferredBack) {
      transferredBack = true
      try {
        worker.postMessage({ id, error: String((err as Error)?.message ?? err), buf }, [buf])
      } catch {
        worker.postMessage({ id, error: String((err as Error)?.message ?? err) })
      }
    }
  } finally {
    if (!transferredBack) releaseBuffer(buf)
  }
}

async function installBridges(buf: ArrayBuffer | null): Promise<void> {
  if (!buf || buf.byteLength === 0) return
  try {
    const core = await getCore()
    if (!core.bay_bridges) return
    const bytes = new Uint8Array(buf)
    const at = core.bay_room(bytes.length)
    wasmView(Uint8Array, core.memory, at, bytes.length).set(bytes)
    if (core.bay_bridges() < 0) {
      console.error('bridge survey invalid in cook worker; load-time street mound repair disabled')
    }
  } catch (err) {
    console.error(`bridge survey install failed in cook worker: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    releaseBuffer(buf)
  }
}

self.onmessage = (e: MessageEvent<CookMsg>) => {
  const data = e.data
  if (!data) return
  if ('wasm' in data) {
    deliverWasm(data.wasm ?? null)
    return
  }
  if ('bridges' in data) {
    const next = queue.then(() => installBridges(data.bridges))
    queue = next.catch(() => {})
    return
  }
  const next = queue.then(() => handle(data))
  queue = next.catch(() => {})
}
