import { stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SW_SOURCE = stripTypeScriptTypes(readFileSync(new URL('./sw.ts', import.meta.url), 'utf8'))

type Listener = (event: object) => void
export interface SwOptions {
  version?: string; precache?: string[]; quota?: number; fetchTimeoutMs?: number
  /** The network the worker sees. */ fetchImpl?: (request: Request | string, init?: RequestInit) => Promise<Response>
}

function createCacheStorage() {
  const stores = new Map<string, Map<string, Response>>()
  const keyOf = (req: string | Request) => (typeof req === 'string' ? new URL(req, 'https://voxels.world').href : req.url)
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map())
    const map = stores.get(name)!
    return {
      async put(req: string | Request, res: Response) { map.set(keyOf(req), res) },
      async match(req: string | Request) {
        const hit = map.get(keyOf(req))
        return hit ? hit.clone() : undefined
      },
      async keys() { return [...map.keys()].map((u) => new Request(u)) },
      async delete(req: string | Request) { return map.delete(keyOf(req)) },
    }
  }
  return {
    stores,
    caches: {
      open,
      async has(name: string) { return stores.has(name) },
      async keys() { return [...stores.keys()] },
      async delete(name: string) { return stores.delete(name) },
    },
  }
}

export function loadSw({ version = 'abc123def456', precache = ['/', '/manifest.webmanifest', '/page/core.wasm'], fetchImpl, quota = 2 * 1024 * 1024 * 1024, fetchTimeoutMs }: SwOptions = {}) {
  const { stores, caches } = createCacheStorage()
  const listeners = new Map<string, Listener[]>()
  let skipped = false, claimed = false
  const selfObj = {
    location: new URL('https://voxels.world/sw.js'),
    navigator: { storage: { estimate: async () => ({ quota, usage: 0 }) } },
    skipWaiting: async () => { skipped = true },
    clients: { claim: async () => { claimed = true } },
    addEventListener(type: string, fn: Listener) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type)!.push(fn)
    },
  }
  let code = SW_SOURCE
    .replace("/*SHELL_VERSION*/'dev'", JSON.stringify(version))
    .replace("/*PRECACHE*/['/', '/manifest.webmanifest', '/icons/favicon.png']", JSON.stringify(precache))
  if (fetchTimeoutMs !== undefined) {
    code = code.replace('const RELEASE_FETCH_TIMEOUT_MS = 12_000', `const RELEASE_FETCH_TIMEOUT_MS = ${Number(fetchTimeoutMs)}`)
  }
  const context = vm.createContext({
    self: selfObj,
    caches,
    fetch: fetchImpl,
    Request,
    Response,
    Headers,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Map,
    Set,
    Promise,
    Number,
    Math,
    JSON,
    Error,
    console,
  })
  vm.runInContext(code, context, { filename: 'sw.js' })

  const dispatchLifecycle = async (type: string, init: object = {}) => {
    const waits: Promise<unknown>[] = []
    for (const fn of listeners.get(type) ?? []) fn({ ...init, waitUntil: (p: Promise<unknown>) => waits.push(p) })
    await Promise.all(waits)
  }
  const dispatchFetch = async (url: string | URL | Request, init: RequestInit = {}, extra: { mode?: string } = {}) => {
    const req = new Request(url, init)
    if (extra.mode) Object.defineProperty(req, 'mode', { value: extra.mode })
    // The listener sets it, which the compiler does not follow.
    let responded = null as Promise<Response> | null
    const waits: Promise<unknown>[] = []
    for (const fn of listeners.get('fetch') ?? []) {
      fn({
        request: req,
        respondWith(p: Promise<Response>) { responded = p },
        waitUntil(p: Promise<unknown>) { waits.push(p) },
      })
    }
    if (!responded) return { handled: false, response: null, settled: async () => { await Promise.all(waits) } }
    const response = await responded
    await Promise.all(waits)
    return { handled: true, response }
  }
  const dispatchMessage = async (data: unknown) => {
    const waits: Promise<unknown>[] = []
    for (const fn of listeners.get('message') ?? []) fn({ data, waitUntil: (p: Promise<unknown>) => waits.push(p) })
    await Promise.all(waits)
  }
  return { stores, caches, dispatchLifecycle, dispatchFetch, dispatchMessage, state: () => ({ skipped, claimed }) }
}
