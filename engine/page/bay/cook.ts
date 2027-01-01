import type { CoreCache } from './compile.ts'
import { digest, type StreamContext, type TileBuffer } from './context.ts'
import { stripWireFixtures } from './fixtures.ts'
import type { StaticPacks } from './packs.ts'
import type { Tally } from './telemetry.ts'
import type { CookSurveyName } from '../bay-cook.ts'

export type DigestBuffer = (
  buf: ArrayBuffer,
  opts?: { expectedHash?: string; makeWireBlob?: boolean },
) => Promise<{ sum: string | null; buf: ArrayBuffer; wireBlob?: Blob }>

const OFFTHREAD_DIGEST_MIN_BYTES = 262_144

/** True only for fine L0 `BAY1` packs (`gstep == 10 && tstep == 5`) where `level_street_mounds` runs (#1115). */
export function isFineBay1(b: TileBuffer | null): boolean {
  if (!b || b.byteLength < 64) return false
  const dv = new DataView(b, 0, 36)
  return dv.getUint32(0, true) === 0x31594142 && dv.getInt32(16, true) === 10 && dv.getInt32(32, true) === 5
}

/** How long a phone keeps the cook worker with nothing to cook: enough to batch consecutive tile cooks without pinning an extra ~65 MiB generated-city core across drives (#2641). */
const IDLE_MS = 1200, IDLE_WITH_BUILDINGS_MS = 5_000

// ── Off-thread once-per-tile Bay pre-cooking (`BAY1` -> `BAYC`) ──
export function createCookWorker(env: StreamContext, { shareCore }: CoreCache, packs: StaticPacks, tally: Tally) {
  const { WASM_SHARED_QUERY } = env
  const { surveyedBridgesOrWarn, surveyedKerbs, streamedRules, mainPackReleaseGuard } = packs
  let cookWorker: Worker | null = null
  let sentSurveys = false
  /** The rules the worker holds, by the very buffer: others that came since are sent to it as well. */
  let sentRules: TileBuffer | null = null
  let cookSeq = 0
  let digestSeq = 0
  let cookFailures = 0
  let cookIdleTimer: ReturnType<typeof setTimeout> | null = null
  const cooking = new Map<number, { resolve: (out: ArrayBuffer) => void; reject: (err: Error) => void }>()
  const digesting = new Map<number, { resolve: (out: { sum: string | null; buf: ArrayBuffer; wireBlob?: Blob }) => void; reject: (err: Error) => void }>()

  function clearCookIdle() {
    if (cookIdleTimer !== null) { clearTimeout(cookIdleTimer); cookIdleTimer = null }
  }
  function scheduleCookIdle() {
    if (env.DEVICE !== 'phone' || cooking.size > 0 || digesting.size > 0 || !cookWorker) return
    clearCookIdle()
    cookIdleTimer = setTimeout(() => {
      cookIdleTimer = null
      if (cooking.size === 0 && digesting.size === 0 && cookWorker) {
        cookWorker.terminate()
        cookWorker = null
        sentSurveys = false
        sentRules = null
      }
    }, sentRules && packs.generated ? IDLE_WITH_BUILDINGS_MS : IDLE_MS)
  }
  function stopCookWorker(reason: string) {
    clearCookIdle()
    const w = cookWorker
    cookWorker = null
    sentSurveys = false
    sentRules = null
    if (w) { try { w.terminate() } catch {} }
    const err = new Error(reason)
    for (const job of cooking.values()) job.reject(err)
    cooking.clear()
    for (const job of digesting.values()) job.reject(err)
    digesting.clear()
  }
  function ensureCookWorker(): Worker | null {
    if (!env.owns || typeof Worker !== 'function' || cookFailures >= 3) return null
    clearCookIdle()
    if (cookWorker) return cookWorker
    try {
      const w = shareCore(new Worker(new URL(`../bay-cook.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
      w.onmessage = (e: MessageEvent<{ id?: number; digestId?: number; sum?: string | null; wireBlob?: Blob; cooked?: ArrayBuffer; invalid?: boolean; error?: string; buf?: ArrayBuffer }>) => {
        if (typeof e.data.digestId === 'number') {
          const job = digesting.get(e.data.digestId)
          if (!job) return
          digesting.delete(e.data.digestId)
          scheduleCookIdle()
          if (e.data.buf && !e.data.error) {
            job.resolve({ sum: e.data.sum ?? null, buf: e.data.buf, wireBlob: e.data.wireBlob })
          } else {
            job.reject(new Error(e.data.error ?? 'bay digest failed'))
          }
          return
        }
        if (typeof e.data.id !== 'number') return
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
      sentRules = null
      return w
    } catch {
      cookFailures = 3
      return null
    }
  }
  function send(w: Worker, survey: CookSurveyName, buf: TileBuffer | null) {
    if (w !== cookWorker || !buf?.byteLength) return
    // The original may be shared by the page, mover and sector workers.
    if (!(buf instanceof ArrayBuffer)) return w.postMessage({ survey, bytes: buf })
    const bytes = buf.slice(0)
    w.postMessage({ survey, bytes }, [bytes])
  }

  /**
   * Pre-cooks a raw `BAY1` tile into a flat `BAYC` pack once on the cook worker so main, mover, and sector cores
   * ingest it in < 0.5 ms. Falls back cleanly to raw `BAY1` (with `stripWireFixtures` on L0) when workers are absent
   * (Node tests) or if the cook worker fails.
   *
   * The worker holds the place's rules, with a generated city's buildings: what those leave of a tile, its sidewalks and
   * its drives are worked out here once and go with it (core/src/bay/fit_cache.rs). No core takes a tile in before it has
   * the rules, so to wait for them holds nothing up.
   */
  async function cookTile(raw: ArrayBuffer, stripWires: boolean): Promise<ArrayBuffer> {
    if (raw.byteLength < 64 || new DataView(raw, 0, 4).getUint32(0, true) !== 0x31594142) return raw
    const fine = isFineBay1(raw)
    // Only fine L0 tiles run `level_street_mounds` and need `bridges.bin` installed before cooking; coarse L1/L2
    // tiles must never wait on the bridge download (#1115).
    const [bridges, rules] = await Promise.all([fine ? surveyedBridgesOrWarn() : null, streamedRules().catch(() => null)])
    // (A tile among a city's houses that is cooked without its kerbs is fitted again by every core that takes it. Once
    // the worker has them there is nothing to wait for: the page may have let its own copy go.)
    if (fine && packs.generated && !(cookWorker && sentSurveys)) await surveyedKerbs().catch(() => null)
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
    if (w !== cookWorker) return stripWires ? stripWireFixtures(raw) : raw
    // The rules go in the same turn as the tile: another tile's, of a live edit, never come between the two.
    if (rules !== sentRules) {
      try {
        send(w, 'world_rules_load', rules)
      } catch (err) {
        cookFailures++
        stopCookWorker(String(err))
        return stripWires ? stripWireFixtures(raw) : raw
      }
      sentRules = rules
    }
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

  /** Offloads large-tile SHA-256 (+ optional wire Blob copy) to the cook worker via zero-copy transfer (#2855). */
  const digestBuffer: DigestBuffer = async (buf, opts) => {
    if (buf.byteLength < OFFTHREAD_DIGEST_MIN_BYTES || !globalThis.crypto?.subtle) {
      return { sum: await digest(buf), buf }
    }
    // Never spawn a fresh cook worker just to hash a warm cache hit that needs no wire Blob.
    const w = cookWorker ?? (opts?.makeWireBlob ? ensureCookWorker() : null)
    if (!w) return { sum: await digest(buf), buf }
    const digestId = ++digestSeq
    return new Promise((resolve, reject) => {
      digesting.set(digestId, { resolve, reject })
      try {
        w.postMessage({ digestId, buf, expectedHash: opts?.expectedHash, makeWireBlob: !!opts?.makeWireBlob }, [buf])
      } catch (err) {
        digesting.delete(digestId)
        scheduleCookIdle()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  return { cookTile, digestBuffer }
}
