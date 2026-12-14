// Background Fetch owns the transfer while the page is frozen. The worker saves the responses before
// recordsAvailable expires. Only the normal R5 digest check and OPFS commit can make the Place playable.
import type { Plan, Progress } from './offline.ts'
import { fetchWireCopy } from './stored.ts'

interface Transfer {
  downloaded: number
  result: '' | 'success' | 'failure'
  failureReason: string
  abort(): Promise<boolean>
}
interface Manager {
  get(id: string): Promise<Transfer | undefined>
  fetch(id: string, requests: Request[], options: { title: string; downloadTotal: number }): Promise<Transfer>
}

const prefix = 'vw-place-v1-'
const marker = '/.vw-place-result'
const placePrefix = (place: string) => prefix + encodeURIComponent(place) + ':'
const key = (place: string, plan: Plan) => placePrefix(place) + plan.release + '-' + plan.tier

// Refresh leaves other Places and the current release alone. Cancel drops this Place, Clear drops all.
export async function discardTransfer(place?: string, keep?: Plan) {
  if (!globalThis.caches) return
  try {
    const scope = place ? placePrefix(place) : prefix
    const current = place && keep ? key(place, keep) : null
    const ids = (await caches.keys()).filter(id => id.startsWith(scope) && id !== current)
    if (!ids.length) return
    const reg = await navigator.serviceWorker?.getRegistration() as (ServiceWorkerRegistration & { backgroundFetch?: Manager }) | undefined
    for (const id of ids) {
      const active = await reg?.backgroundFetch?.get(id).catch(() => undefined)
      await active?.abort().catch(() => {})
      await caches.delete(id)
    }
  } catch { /* optional browser storage */ }
}

export async function backgroundPlace(plan: Plan, held: Map<string, number>, source: { id: string; name: string }, signal: AbortSignal,
  progress: (p: Progress) => void, gentle: boolean) {
  if (!globalThis.navigator?.serviceWorker || !globalThis.caches || !plan.exact) return
  const id = key(source.id, plan)
  const todo = plan.objects.filter(o => !held.has(o.hash))
  if (!todo.length) return
  const todoBytes = todo.reduce((sum, o) => sum + o.wire!, 0)
  let job: Transfer | undefined
  const abort = () => { void job?.abort().catch(() => {}) }
  try {
    const reg = await navigator.serviceWorker.getRegistration() as (ServiceWorkerRegistration & { backgroundFetch?: Manager }) | undefined
    const manager = reg?.backgroundFetch
    if (!reg?.active || !manager?.fetch || !manager.get) return
    const cache = await caches.open(id)
    let result = await cache.match(marker)
    if (!result) {
      job = await manager.get(id)
      if (!job) {
        if (gentle || signal.aborted) return
        const urls = todo.map(o => {
          const url = new URL(o.url)
          if (url.origin !== location.origin) throw new Error('external release')
          if (o.wire! < o.bytes) url.pathname += '.br'
          return new Request(url, { priority: 'low' })
        })
        job = await manager.fetch(id, urls, { title: `Download ${source.name}`, downloadTotal: todoBytes })
      }
      if (signal.aborted) { abort(); return }
      signal.addEventListener('abort', abort, { once: true })
      // Poll the durable handoff too: a page restored after suspension can miss all progress events.
      let finished = 0
      while (!signal.aborted && !(result = await cache.match(marker))) {
        if (job.failureReason === 'aborted' || !(await caches.has(id))) return 'paused' as const
        if (job.result && ++finished > 120) return // worker lost or replaced; resume normally
        const wireBytes = plan.wireBytes - todoBytes + job.downloaded
        progress({ done: plan.objects.length - todo.length, total: plan.objects.length, wireBytes, totalWire: plan.wireBytes, fetched: 0 })
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
    }
    if (!result || signal.aborted) return
    return {
      fetchCopy: (url: string | URL, hash: string, init?: RequestInit) => fetchWireCopy(url, hash, init, cache),
      clear: () => caches.delete(id).catch(() => false),
    }
  } catch {
    if (job?.failureReason === 'aborted') return 'paused' as const
    // Missing permission, storage, unsupported requests or a rejected registration all use foreground R5.
  } finally { signal.removeEventListener('abort', abort) }
}
