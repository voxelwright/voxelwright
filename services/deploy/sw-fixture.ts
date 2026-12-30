// @ts-nocheck
import { stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SW_SOURCE = stripTypeScriptTypes(readFileSync(new URL('./sw.ts', import.meta.url), 'utf8'))

function createCacheStorage() {
  const stores = new Map()
  const keyOf = (req: string | URL) => (typeof req === 'string' ? new URL(req, 'https://voxels.world').href : req.url)
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map())
    const map = stores.get(name)
    return {
      async put(req: string | URL, res) { map.set(keyOf(req), res) },
      async match(req: string | URL) {
        const hit = map.get(keyOf(req))
        return hit ? hit.clone() : undefined
      },
      async keys() { return [...map.keys()].map((u) => new Request(u)) },
      async delete(req: string | URL) { return map.delete(keyOf(req)) },
    }
  }
  return {
    stores,
    caches: {
      open,
      async has(name) { return stores.has(name) },
      async keys() { return [...stores.keys()] },
      async delete(name) { return stores.delete(name) },
    },
  }
}

export function loadSw({ version = 'abc123def456', precache = ['/', '/manifest.webmanifest', '/page/core.wasm'], fetchImpl, quota = 2 * 1024 * 1024 * 1024, fetchTimeoutMs } = {}) {
  const { stores, caches } = createCacheStorage()
  const listeners = new Map()
  let skipped = false, claimed = false
  const selfObj = {
    location: new URL('https://voxels.world/sw.js'),
    navigator: { storage: { estimate: async () => ({ quota, usage: 0 }) } },
    skipWaiting: async () => { skipped = true },
    clients: { claim: async () => { claimed = true } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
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

  const dispatchLifecycle = async (type, init = {}) => {
    const waits = []
    for (const fn of listeners.get(type) ?? []) fn({ ...init, waitUntil: (p) => waits.push(p) })
    await Promise.all(waits)
  }
  const dispatchFetch = async (url: URL | RequestInfo, init = {}, extra = {}) => {
    const req = new Request(url, init)
    if (extra.mode) Object.defineProperty(req, 'mode', { value: extra.mode })
    let responded = null
    const waits = []
    for (const fn of listeners.get('fetch') ?? []) {
      fn({
        request: req,
        respondWith(p) { responded = p },
        waitUntil(p) { waits.push(p) },
      })
    }
    if (!responded) return { handled: false, response: null, settled: async () => { await Promise.all(waits) } }
    const response = await responded
    await Promise.all(waits)
    return { handled: true, response }
  }
  const dispatchMessage = async (data) => {
    const waits = []
    for (const fn of listeners.get('message') ?? []) fn({ data, waitUntil: (p) => waits.push(p) })
    await Promise.all(waits)
  }
  return { stores, caches, dispatchLifecycle, dispatchFetch, dispatchMessage, state: () => ({ skipped, claimed }) }
}
