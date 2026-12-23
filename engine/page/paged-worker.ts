// Worker entry for ?brickmap=paged. The page sends at most one outstanding
// turn. The Bay tile port stays live while an intent waits for its survey.
import { need, open } from './bay.ts'
import type { CoreBrowserExports } from './core-abi.d.ts'
import { PagedRuntime, type Turn } from './paged-runtime.ts'

let world: PagedRuntime | undefined

self.addEventListener('message', async (event: MessageEvent<Turn>) => {
  const turn = event.data
  if (turn.type !== 'paged') return
  try {
    if (turn.open) {
      const { podium, module } = turn.open
      // The standalone podium needs no SF survey, pack cache or tile port.
      const core = module ? new WebAssembly.Instance(module).exports as unknown as CoreBrowserExports
        : await open<CoreBrowserExports>(new URL('./core.wasm', import.meta.url).href)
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
  } catch (err) {
    self.postMessage({ error: String((err as Error).stack ?? err) })
  }
})
