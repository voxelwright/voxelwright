import { sha256, tileStore } from '../tile-store.ts'
import { digest, type Core, type StreamContext } from './context.ts'
import type { Requests } from './requests.ts'

export const buildOf = (url: string) => /^\/page\/core\.wasm\?v=([a-f0-9]{64})$/.exec(url)?.[1] ?? 'other'

/** `hashes` says whether the city may be bound to its core, so that each module's bytes are hashed as they come (`compiledFrom`). */
export function createCoreCache(env: StreamContext, requests: Requests, hashes: () => boolean = () => false) {
  const { readTimed } = requests
  // ── Compiled WebAssembly.Module cache on the page (compile once, instantiate in every worker) ──
  const compiledModules = new Map<string, Promise<WebAssembly.Module>>()
  /** The digest of the very bytes each module was compiled from, by address, where `hashes` said so. */
  const sources = new Map<string, Promise<string | null>>()
  const hashed = (url: string, bytes: Promise<ArrayBuffer>) => { const is = bytes.then(digest).catch(() => null); sources.set(url, is); return is }
  let defaultCoreModule: Promise<WebAssembly.Module> | null = null
  let cookDigest: Promise<string | null> | undefined
  let cookModule: WebAssembly.Module | undefined, cookBuild: string | undefined
  const tileBuild = new WeakMap<object, string>()

  async function fetchAndCompile(url: string): Promise<WebAssembly.Module> {
    // Bound both the original realm pin and a retry on a refreshed pin.
    // compileCore evicts the rejected promise so the same digest can retry.
    if (buildOf(url) !== 'other') return readTimed(url, async response => {
      if (!response.ok) throw new Error(`${url}: ${response.status}`)
      if (hashes()) void hashed(url, response.clone().arrayBuffer())
      if (typeof WebAssembly.compileStreaming === 'function' && response.headers.get('content-type') === 'application/wasm') {
        return WebAssembly.compileStreaming(response)
      }
      return WebAssembly.compile(await response.arrayBuffer())
    }, requests.fetchTimeout, fetch)
    // Static builds also serve the stock module at an unversioned URL. Hash the
    // same response that gets compiled. Never reuse a cook under the name "stock".
    const req = fetch(url)
    if (hashes()) {
      const is = hashed(url, req.then(r => r.clone().arrayBuffer()))
      if (!defaultCoreModule && tileStore.enabled) cookDigest = is
    } else if (!defaultCoreModule && tileStore.enabled) {
      cookDigest = req.then(r => r.clone().arrayBuffer()).then(sha256).catch(() => null)
    }
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        return await WebAssembly.compileStreaming(req)
      } catch (err) {
        const res = await req.catch(() => null)
        if (!res || !res.ok) throw err
        if (res.bodyUsed) {
          const retry = await fetch(url)
          if (!retry.ok) throw new Error(`${url}: ${retry.status}`)
          const bytes = await retry.arrayBuffer()
          if (hashes()) void hashed(url, Promise.resolve(bytes))
          return WebAssembly.compile(bytes)
        }
        return WebAssembly.compile(await res.arrayBuffer())
      }
    }
    const res = await req
    if (!res.ok) throw new Error(`${url}: ${res.status}`)
    return WebAssembly.compile(await res.arrayBuffer())
  }

  /** Compiles `core.wasm` once per URL via `compileStreaming` (with `compile(arrayBuffer)` fallback) and caches the module. */
  function compileCore(url: string): Promise<WebAssembly.Module> {
    let p = compiledModules.get(url)
    if (!p) {
      p = fetchAndCompile(url)
      compiledModules.set(url, p)
      p.catch(() => {
        if (compiledModules.get(url) === p) compiledModules.delete(url)
        if (defaultCoreModule === p) defaultCoreModule = null
      })
    }
    if (!defaultCoreModule) {
      defaultCoreModule = p
      void p.then(module => {
        cookModule = module
        const build = buildOf(url)
        cookBuild = build === 'other' ? 'stock' : build
        if (build !== 'other') cookDigest = Promise.resolve(build)
      }, () => {})
    }
    return p
  }

  let stockURL: string | undefined
  type WorkerModule = { wasm: WebAssembly.Module; build: string }
  let stockModule: Promise<WorkerModule> | undefined

  // Load the independent stock URL only on recovery. The file can contain the
  // very same failing bytes. In that case leave the worker on its retry backoff.
  function recoveryModule(failed: string): Promise<WorkerModule> {
    stockModule ??= readTimed(stockURL!, async r => {
      if (!r.ok) throw new Error('Stock core unavailable')
      const bytes = await r.arrayBuffer()
      return { wasm: await WebAssembly.compile(bytes), build: await digest(bytes) ?? 'stock' }
    })
    const loading = stockModule
    return loading.then(result => {
      if (result.build === buildOf(failed)) throw new Error('Stock core matches the rejected build')
      return result
    }).catch(err => {
      if (stockModule === loading) stockModule = undefined
      throw err
    })
  }

  /** Returns the cached compiled `WebAssembly.Module` promise for `url` (or the default core), if any. */
  const compiledCore = (url?: string): Promise<WebAssembly.Module> | null =>
    url ? (compiledModules.get(url) ?? null) : defaultCoreModule

  /** Sends the page's compiled `WebAssembly.Module` to a standalone fine-core worker (`streetfaces.ts`). */
  function shareCore(worker: Worker): Worker {
    const modPromise = defaultCoreModule
    if (modPromise) {
      void modPromise.then(
        (wasm) => { try { worker.postMessage({ wasm }) } catch {} },
        () => { try { worker.postMessage({ wasm: null }) } catch {} },
      )
    } else {
      try { worker.postMessage({ wasm: null }) } catch {}
    }
    return worker
  }

  async function instantiateFromUrl(url: string): Promise<Core> {
    if (env.owns) {
      const mod = await compileCore(url)
      return (await WebAssembly.instantiate(mod, {})).exports as unknown as Core
    }
    if (typeof WebAssembly.instantiateStreaming === 'function') {
      try {
        return (await WebAssembly.instantiateStreaming(fetch(url), {})).instance.exports as unknown as Core
      } catch (err) {
        if (err instanceof TypeError || /mime|wasm|streaming/i.test(String(err))) {
          const res = await fetch(url)
          if (!res.ok) throw new Error(`${url}: ${res.status}`)
          return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports as unknown as Core
        }
        throw err
      }
    }
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: ${res.status}`)
    return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports as unknown as Core
  }

  function usesCookModule(url: string, module?: WebAssembly.Module) {
    return module ? module === cookModule : compiledModules.get(url) === defaultCoreModule
  }

  /** What the module at `url` was compiled from; null where it cannot be told. */
  const compiledFrom = (url: string): Promise<string | null> => sources.get(url) ?? Promise.resolve(null)

  return {
    compiledFrom,
    compileCore, compiledCore, shareCore, recoveryModule, instantiateFromUrl, usesCookModule, tileBuild,
    get cookDigest() { return cookDigest },
    get cookBuild() { return cookBuild },
    get stockURL() { return stockURL },
    setStockURL(url: string) { stockURL = url },
  }
}

export type CoreCache = ReturnType<typeof createCoreCache>
