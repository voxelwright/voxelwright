// Worker entry for ?brickmap=paged. The page sends at most one outstanding
// turn. The Bay tile port stays live while an intent waits for its survey.
import { DEVICE, need, open } from './bay.ts'
import type { CoreBrowserExports } from './core-abi.d.ts'
import { PagedRuntime, type Turn } from './paged-runtime.ts'

let world: PagedRuntime | undefined
let coreRef: CoreBrowserExports | undefined
let podiumMode = false
let warmedBucket = ''
let warming = false

self.addEventListener('message', async (event: MessageEvent<Turn>) => {
  const turn = event.data
  if (turn.type !== 'paged') return
  try {
    if (turn.open) {
      const { podium, module } = turn.open
      podiumMode = podium
      // The standalone podium needs no SF survey, pack cache or tile port.
      const core = module ? new WebAssembly.Instance(module).exports as unknown as CoreBrowserExports
        : await open<CoreBrowserExports>(new URL('./core.wasm', import.meta.url).href)
      coreRef = core
      warmedBucket = ''
      world = new PagedRuntime(core, turn.open, async b => podium ||
        need(core, b[0] - 64, b[2] - 64, b[3] + 64, b[5] + 64, 1, 8000))
    }
    if (!world) throw new Error('Paged world has not opened')
    const result = await world.run(turn)
    const transfer: Transferable[] = [result.data.buffer, result.ranges.buffer, result.roots.buffer]
    for (const sample of result.samples) transfer.push(sample.buffer)
    for (const tile of result.floors) transfer.push(tile.heights.buffer)
    for (const r of result.reactions) {
      if (r.patch) transfer.push(r.patch.buffer)
      if (r.damage) transfer.push(r.damage.buffer)
      if (r.impact?.floor) transfer.push(r.impact.floor.buffer)
      if (r.impact?.smoke) transfer.push(r.impact.smoke.buffer)
      for (const room of r.rooms) transfer.push(room.edit.words.buffer)
    }
    self.postMessage(result, { transfer })
    // On Desktop/Tablet (never Phone, where `keep[0] = 2`), pre-warm Bay L0 survey tiles within
    // 150 m of the camera asynchronously on non-impact turns (25.6 m stride -> >= 124 m ahead is
    // already resident before any rocket reaches it, avoiding 20-28 ms `bay_load` stalls inside
    // `surveyed()` during impacts, #2855).
    if (!podiumMode && DEVICE !== 'phone' && coreRef && turn.eye && !warming && !result.reactions.some(r => r.impact)) {
      const [ex, ez] = turn.eye
      const bucket = `${Math.floor(ex / 256)},${Math.floor(ez / 256)}`
      if (bucket !== warmedBucket) {
        warming = true
        void need(coreRef, ex - 1500, ez - 1500, ex + 1500, ez + 1500, 1, 8000)
          .then(ok => { if (ok) warmedBucket = bucket })
          .catch(() => false)
          .finally(() => { warming = false })
      }
    }
  } catch (err) {
    self.postMessage({ error: String((err as Error).stack ?? err) })
  }
})
