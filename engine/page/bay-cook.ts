// Pre-cooks raw `BAY1` Bay tiles into flat `BAYC` binary packs off the page thread (#903):
// runs ground/roof/canopy/sidewalk/fixture repair and CSR patch indexing once per fetched tile
// so the main thread, mover worker, and all sector workers ingest cooked packs in < 0.5 ms.
import { releaseBuffer, wasmView } from './wasm.ts'

import type { CoreSubset } from './core-abi.d.ts'

type CookCore = CoreSubset<
  'bay_room' | 'bay_cook' | 'bay_cooked',
  'bay_bridges' | 'bay_kerbs' | 'world_rules_load' | 'world_budget'
>

type CookAsk = { id: number; buf: ArrayBuffer; stripWires: boolean }
type DigestAsk = { digestId: number; buf: ArrayBuffer; expectedHash?: string; makeWireBlob?: boolean }
/** What a tile is fitted to besides itself. The rules may be shared with other workers. */
export type CookSurveyName = 'bay_bridges' | 'bay_kerbs' | 'world_rules_load'
type CookSurvey = { survey: CookSurveyName; bytes: ArrayBufferLike }
type CookMsg = { wasm: WebAssembly.Module | null } | CookSurvey | CookAsk | DigestAsk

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
// (A tile's houses are each asked once for their garages, so this core keeps as few of them built as a phone's.)
const getCore = (): Promise<CookCore> => (corePromise ??= openCore().then((core) => { core.world_budget?.(2, 4, 0, 0); return core }))
let queue: Promise<void> = Promise.resolve()

async function handle(ask: CookAsk): Promise<void> {
  const { id, buf, stripWires } = ask
  let transferredBack = false
  try {
    const core = await getCore()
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

async function installSurvey({ survey, bytes }: CookSurvey): Promise<void> {
  try {
    const core = await getCore()
    const install = core[survey]
    if (!install) return
    const at = core.bay_room(bytes.byteLength)
    wasmView(Uint8Array, core.memory, at, bytes.byteLength).set(new Uint8Array(bytes))
    if (install() < 0) console.error(`cook worker rejected ${survey}`)
  } catch (err) {
    console.error(`cook worker ${survey} failed: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    releaseBuffer(bytes)
  }
}

/** Off-thread SHA-256 verification (+ optional wire Blob copy) with zero-copy ArrayBuffer round-trip (#2855). */
async function handleDigest(ask: DigestAsk): Promise<void> {
  const { digestId, buf, expectedHash, makeWireBlob } = ask
  try {
    let sum: string | null = null
    if (globalThis.crypto?.subtle) {
      const hash = await crypto.subtle.digest('SHA-256', buf)
      sum = [...new Uint8Array(hash)].map((v) => v.toString(16).padStart(2, '0')).join('')
    }
    const wireBlob = makeWireBlob && sum && (!expectedHash || sum === expectedHash)
      ? new Blob([new Uint8Array([0]), buf])
      : undefined
    worker.postMessage({ digestId, sum, buf, ...(wireBlob ? { wireBlob } : {}) }, [buf])
  } catch (err) {
    try {
      worker.postMessage({ digestId, error: String((err as Error)?.message ?? err), buf }, [buf])
    } catch {
      worker.postMessage({ digestId, error: String((err as Error)?.message ?? err) })
    }
  }
}

self.onmessage = (e: MessageEvent<CookMsg>) => {
  const data = e.data
  if (!data) return
  if ('wasm' in data) {
    deliverWasm(data.wasm ?? null)
    return
  }
  if ('digestId' in data) {
    void handleDigest(data)
    return
  }
  if ('survey' in data) {
    const next = queue.then(() => installSurvey(data))
    queue = next.catch(() => {})
    return
  }
  const next = queue.then(() => handle(data))
  queue = next.catch(() => {})
}
