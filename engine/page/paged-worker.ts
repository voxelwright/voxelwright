// Worker entry for ?brickmap=paged. The page sends at most one outstanding
// turn. The Bay tile port stays live while an intent waits for its survey.
import { DEVICE, need, open, releaseMakerTiles, setBudgetTier, TIER_CODE } from './bay.ts'
import type { CoreBrowserExports } from './core-abi.d.ts'
import { PagedRuntime, type Turn } from './paged-runtime.ts'

const IDLE_TRIM_MS = 1500
let world: PagedRuntime | undefined
let coreRef: CoreBrowserExports | undefined
let podiumMode = false
let activeTier: number = TIER_CODE
let warmedBucket = ''
let warming = false
let idleTrimTimer: ReturnType<typeof setTimeout> | null = null

function clearIdleTrim() {
  if (idleTrimTimer !== null) {
    clearTimeout(idleTrimTimer)
    idleTrimTimer = null
  }
}

function schedulePhoneTrim() {
  if (activeTier !== 2 || podiumMode || !coreRef || !world) return
  if (world.queue.surveying) return
  clearIdleTrim()
  idleTrimTimer = setTimeout(() => {
    idleTrimTimer = null
    if (activeTier !== 2 || podiumMode || !coreRef || !world || world.queue.surveying) return
    releaseMakerTiles(coreRef)
    try { coreRef.bay_trim_lean?.() } catch { /* ignore */ }
  }, IDLE_TRIM_MS)
}

self.addEventListener('message', async (event: MessageEvent<Turn>) => {
  const turn = event.data
  if (turn.type !== 'paged') return
  clearIdleTrim()
  try {
    if (turn.open) {
      const { podium, module } = turn.open
      podiumMode = podium
      activeTier = typeof turn.open.tier === 'number' ? turn.open.tier : TIER_CODE
      if (activeTier !== TIER_CODE) {
        setBudgetTier(activeTier === 2 ? 'phone' : activeTier === 1 ? 'tablet' : 'desktop')
      }
      // The standalone podium needs no SF survey, pack cache or tile port.
      const core = module ? new WebAssembly.Instance(module).exports as unknown as CoreBrowserExports
        : await open<CoreBrowserExports>(new URL('./core.wasm', import.meta.url).href)
      // Enforce device tier caps inside the paged worker (reuse_packs, 8 MiB phone house cache,
      // lean spare-pack cap, and initial scratch trim) so phone pagedWasm stays bounded (#2641).
      core.world_budget?.(activeTier, 4, 0, 0)
      core.bay_lean_recycle?.(activeTier === 2 ? 1 : 0)
      if (activeTier === 2) {
        try { core.bay_trim_lean?.() } catch { /* ignore */ }
      }
      coreRef = core
      warmedBucket = ''
      // A phone can still be waiting for the page's first tile attempt
      // (12 s) when 8 s expire. Allow its backoff and next attempt too.
      // PagedRuntime keeps replying and installing seeds in the meantime.
      const surveyMs = activeTier === 2 || DEVICE === 'phone' ? 30_000 : 8000
      world = new PagedRuntime(core, turn.open, async b => podium ||
        need(core, b[0] - 64, b[2] - 64, b[3] + 64, b[5] + 64, 1, surveyMs))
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
    if (activeTier === 2 && result.remaining === 0) {
      schedulePhoneTrim()
    }
    // On Desktop/Tablet (never Phone, where `keep[0] = 2`), pre-warm Bay L0 survey tiles within
    // 150 m of the camera asynchronously on non-impact turns (25.6 m stride -> >= 124 m ahead is
    // already resident before any rocket reaches it, avoiding 20-28 ms `bay_load` stalls inside
    // `surveyed()` during impacts, #2855).
    if (!podiumMode && activeTier !== 2 && DEVICE !== 'phone' && coreRef && turn.eye && !warming && !result.reactions.some(r => r.impact)) {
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
    // WebKit stacks can begin with the location and omit the error itself.
    const stack = err instanceof Error ? err.stack : undefined
    self.postMessage({ error: stack?.includes(String(err)) ? stack : [String(err), stack].filter(Boolean).join('\n') })
  }
})
