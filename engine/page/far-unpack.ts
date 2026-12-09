import { cachedPacks, setPackBudget } from './pack.ts'
import { readFar, type FarJob } from './far-fetch.ts'
import { releaseBuffer } from './wasm.ts'

// Fetches and unpacks far-model tiles off the page's thread (#83, #974): the page posts what it wants (far-fetch.ts),
// this worker fetches the tile or its pack, keeps the far packs in its own bounded cache, decodes the JSON header,
// transposes grouped 20-byte face columns into interleaved vertices, and transfers the faces back. `{ id, abort }`
// cancels a request: its own fetch is aborted and nothing is posted for it.
const running = new Map<number, AbortController>()
let packs = 0
let packBytes = 0

self.onmessage = async (e: MessageEvent<FarJob | { id: number; abort: true }>) => {
  const m = e.data
  if ('abort' in m) { running.get(m.id)?.abort(); running.delete(m.id); return }
  if (m.packs !== packs || m.packBytes !== packBytes) setPackBudget(packs = m.packs, packBytes = m.packBytes)
  const ac = new AbortController()
  running.set(m.id, ac)
  try {
    const r = await readFar(m, ac.signal)
    if (ac.signal.aborted) { releaseBuffer(r.buf); return }
    self.postMessage({ id: m.id, head: r.head, buf: r.buf, offset: r.offset, length: r.length, wire: r.wire, hot: cachedPacks() }, { transfer: [r.buf] })
  } catch (err) {
    if (!ac.signal.aborted) self.postMessage({ id: m.id, error: String((err as Error)?.message ?? err), hot: cachedPacks() })
  } finally {
    running.delete(m.id)
  }
}
