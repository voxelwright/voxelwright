import type { CoreCache } from './compile.ts'
import type { StreamContext, TileBuffer } from './context.ts'
import { stripWireFixtures } from './fixtures.ts'
import type { StaticPacks } from './packs.ts'
import type { Tally } from './telemetry.ts'

/** True only for fine L0 `BAY1` packs (`gstep == 10 && tstep == 5`) where `level_street_mounds` runs (#1115). */
export function isFineBay1(b: TileBuffer | null): boolean {
  if (!b || b.byteLength < 64) return false
  const dv = new DataView(b, 0, 36)
  return dv.getUint32(0, true) === 0x31594142 && dv.getInt32(16, true) === 10 && dv.getInt32(32, true) === 5
}

// ── Off-thread once-per-tile Bay pre-cooking (`BAY1` -> `BAYC`) ──
export function createCookWorker(env: StreamContext, { shareCore }: CoreCache, { surveyedBridgesOrWarn, surveyedKerbs, mainPackReleaseGuard }: StaticPacks, tally: Tally) {
  const { WASM_SHARED_QUERY } = env
  let cookWorker: Worker | null = null
  let sentSurveys = false
  let cookSeq = 0
  let cookFailures = 0
  let cookIdleTimer: ReturnType<typeof setTimeout> | null = null
  const cooking = new Map<number, { resolve: (out: ArrayBuffer) => void; reject: (err: Error) => void }>()

  function clearCookIdle() {
    if (cookIdleTimer !== null) { clearTimeout(cookIdleTimer); cookIdleTimer = null }
  }
  function scheduleCookIdle() {
    if (env.DEVICE !== 'phone' || cooking.size > 0 || !cookWorker) return
    clearCookIdle()
    cookIdleTimer = setTimeout(() => {
      cookIdleTimer = null
      if (cooking.size === 0 && cookWorker) {
        cookWorker.terminate()
        cookWorker = null
        sentSurveys = false
      }
    }, 1200)
  }
  function stopCookWorker(reason: string) {
    clearCookIdle()
    const w = cookWorker
    cookWorker = null
    sentSurveys = false
    if (w) { try { w.terminate() } catch {} }
    const err = new Error(reason)
    for (const job of cooking.values()) job.reject(err)
    cooking.clear()
  }
  function ensureCookWorker(): Worker | null {
    if (!env.owns || typeof Worker !== 'function' || cookFailures >= 3) return null
    clearCookIdle()
    if (cookWorker) return cookWorker
    try {
      const w = shareCore(new Worker(new URL(`../bay-cook.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
      w.onmessage = (e: MessageEvent<{ id: number; cooked?: ArrayBuffer; invalid?: boolean; error?: string; buf?: ArrayBuffer }>) => {
        const job = cooking.get(e.data.id)
        if (!job) return
        cooking.delete(e.data.id)
        scheduleCookIdle()
        if (e.data.cooked) {
          cookFailures = 0
          job.resolve(e.data.cooked)
        } else if (e.data.invalid && e.data.buf) {
          job.resolve(e.data.buf)
        } else {
          cookFailures++
          if (e.data.buf) job.resolve(e.data.buf)
          else job.reject(new Error(e.data.error ?? 'bay cook failed'))
        }
      }
      w.onerror = () => {
        cookFailures++
        stopCookWorker('bay cook worker failed')
      }
      cookWorker = w
      sentSurveys = false
      return w
    } catch {
      cookFailures = 3
      return null
    }
  }
  function send(w: Worker, survey: 'bay_bridges' | 'bay_kerbs', buf: TileBuffer | null) {
    if (w !== cookWorker || !buf?.byteLength) return
    // The original may be shared by the page, mover and sector workers.
    const bytes = new Uint8Array(buf).slice().buffer
    w.postMessage({ survey, bytes }, [bytes])
  }

  /**
   * Pre-cooks a raw `BAY1` tile into a flat `BAYC` pack once on the cook worker so main, mover, and sector cores
   * ingest it in < 0.5 ms. Falls back cleanly to raw `BAY1` (with `stripWireFixtures` on L0) when workers are absent
   * (Node tests) or if the cook worker fails.
   */
  async function cookTile(raw: ArrayBuffer, stripWires: boolean): Promise<ArrayBuffer> {
    if (raw.byteLength < 64 || new DataView(raw, 0, 4).getUint32(0, true) !== 0x31594142) return raw
    const fine = isFineBay1(raw)
    // Only fine L0 tiles run `level_street_mounds` and need `bridges.bin` installed before cooking; coarse L1/L2
    // tiles must never wait on the bridge download (#1115).
    const bridges = fine ? await surveyedBridgesOrWarn() : null
    const w = ensureCookWorker()
    if (!w) return stripWires ? stripWireFixtures(raw) : raw
    if (fine && !sentSurveys) {
      try {
        send(w, 'bay_bridges', bridges)
      } catch (err) {
        cookFailures++
        stopCookWorker(String(err))
        return stripWires ? stripWireFixtures(raw) : raw
      }
      sentSurveys = true
      // A delayed survey must never hold up the first tile. If already
      // resident, enqueue it ahead of the first cook in this same turn.
      mainPackReleaseGuard.beginHandoff()
      void surveyedKerbs().then(buf => send(w, 'bay_kerbs', buf))
        .catch(err => console.warn('Fitting sidewalks on tile load', err))
        .finally(() => mainPackReleaseGuard.endHandoff())
    }
    if (fine) await Promise.resolve()
    const id = ++cookSeq
    return new Promise<ArrayBuffer>((resolve, reject) => {
      cooking.set(id, { resolve, reject })
      try {
        tally.cooks++
        w.postMessage({ id, buf: raw, stripWires }, [raw])
      } catch (err) {
        cooking.delete(id)
        cookFailures++
        stopCookWorker(String((err as Error)?.message ?? err))
        resolve(stripWires ? stripWireFixtures(raw) : raw)
      }
    })
  }

  return { cookTile }
}
