import { STYLE_C } from '../style.ts'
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
export function createCookWorker(env: StreamContext, { shareCore }: CoreCache, { surveyedBridgesOrWarn }: StaticPacks, tally: Tally) {
  const { WASM_SHARED_QUERY } = env
  let cookWorker: Worker | null = null
  let cookBridgesSent = false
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
        cookBridgesSent = false
      }
    }, 1200)
  }
  function stopCookWorker(reason: string) {
    clearCookIdle()
    const w = cookWorker
    cookWorker = null
    cookBridgesSent = false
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
      cookBridgesSent = false
      return w
    } catch {
      cookFailures = 3
      return null
    }
  }
  /**
   * Pre-cooks a raw `BAY1` tile into a flat `BAYC` pack once on the cook worker so main, mover, and sector cores
   * ingest it in < 0.5 ms. Falls back cleanly to raw `BAY1` (with `stripWireFixtures` on L0) when workers are absent
   * (Node tests) or if the cook worker fails.
   */
  async function cookTile(raw: ArrayBuffer, stripWires: boolean): Promise<ArrayBuffer> {
    if (raw.byteLength < 64 || new DataView(raw, 0, 4).getUint32(0, true) !== 0x31594142) return raw
    const needsBridges = isFineBay1(raw)
    // Only fine L0 tiles run `level_street_mounds` and need `bridges.bin` installed before cooking; coarse L1/L2
    // tiles must never wait on the bridge download (#1115).
    const bridges = needsBridges ? await surveyedBridgesOrWarn() : null
    const w = ensureCookWorker()
    if (!w) return stripWires ? stripWireFixtures(raw) : raw
    const id = ++cookSeq
    return new Promise<ArrayBuffer>((resolve, reject) => {
      cooking.set(id, { resolve, reject })
      try {
        if (needsBridges && !cookBridgesSent) {
          if (bridges && bridges.byteLength > 0) {
            // Copy into a fresh transferable ArrayBuffer (surveyedBridges may return SharedArrayBuffer on isolated pages).
            const copy = new Uint8Array(bridges.byteLength)
            copy.set(new Uint8Array(bridges))
            w.postMessage({ bridges: copy.buffer }, [copy.buffer])
          }
          cookBridgesSent = true
        }
        tally.cooks++
        w.postMessage({ id, buf: raw, stripWires, style: STYLE_C }, [raw])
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
