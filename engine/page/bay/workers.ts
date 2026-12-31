import { canShareBuffer, LEVELS, pause, type Core, type Level, type StreamContext, type TileBuffer, type Landmark } from './context.ts'
import { buildOf, type CoreCache } from './compile.ts'
import type { LandmarkBox } from './landmark-demand.ts'
import type { ManifestSource } from './manifest.ts'
import type { StaticPacks } from './packs.ts'
import type { Tiles } from './tiles.ts'
import type { Said } from './worker-port.ts'

export function createWorkers(
  env: StreamContext, cache: CoreCache, { where }: ManifestSource, packs: StaticPacks, { acquireTile, tileCache: { tiles } }: Tiles,
  opened: Core[], boot: { readonly url?: string; readonly module?: WebAssembly.Module },
) {
  const { FRAME, HOLD, WORLD } = env
  const { heroes, markedSquares, surveyedBridges, surveyedKerbs, streamedLandmarks, landmarkDemandBoxes,
    getLandmarkPack, streamedRules, streamedTunnels, mainPackReleaseGuard, movers } = packs
  const { recoveryModule } = cache
  let phoneShareChain: Promise<void> = Promise.resolve()
  // When `SharedArrayBuffer` is unavailable (plain static origin without COOP/COEP), multiple workers
  // requesting the same freshly cooked ~3 MB tile resolve in one microtask burst and would stack 5x
  // synchronous `postMessage` clones (~6 ms) in a single turn. Send the first reply immediately and
  // pace any back-to-back large ArrayBuffer replies across macrotasks so rAF can paint in between (#2855).
  const LARGE_TILE_CLONE_BYTES = 262_144
  const largeTileReplies: { port: MessagePort; id: number; body: ArrayBuffer; release: () => void; isDead: () => boolean }[] = []
  let largeTilePacing = false
  const flushNextLargeTileReply = () => {
    while (largeTileReplies.length > 0) {
      const next = largeTileReplies.shift()
      if (!next) break
      if (next.isDead()) {
        next.release()
        continue
      }
      try {
        next.port.postMessage({ id: next.id, body: next.body } satisfies Said)
      } catch {
        // Port closed during teardown; refcount is always released below.
      } finally {
        next.release()
      }
      if (largeTileReplies.length > 0) {
        setTimeout(flushNextLargeTileReply, 0)
        return
      }
    }
    largeTilePacing = false
  }
  const replyLargeTile = (port: MessagePort, id: number, body: ArrayBuffer, release: () => void, isDead: () => boolean) => {
    if (!largeTilePacing) {
      largeTilePacing = true
      try {
        if (!isDead()) port.postMessage({ id, body } satisfies Said)
      } finally {
        release()
      }
      setTimeout(flushNextLargeTileReply, 0)
      return
    }
    largeTileReplies.push({ port, id, body, release, isDead })
  }

  /**
   * The page's side: gives a worker the compiled Wasm module immediately, then a port to ask for tiles on (where it
   * streams the Bay), answers it, and asks it every second whether it is there: a worker ended without a word (a tab
   * out of memory) is known by its silence.
   */
  function share(worker: Worker, roadContacts = false, source?: {
    rejected?: string; url: string | null; module: WebAssembly.Module | null
  }): Worker {
    if (roadContacts) {
      movers.add(worker)
      if (packs.contactMarks) worker.postMessage({ roadMarks: packs.contactMarks })
    }
    const { port1, port2 } = new MessageChannel()
    const entry = { port: port1, build: 'pending', memory: { bytes: 0 }, owed: false, missed: 0 }
    let ping: ReturnType<typeof setInterval> | null = null
    let terminated = false
    let ackPacks: (() => void) | null = null
    let packsAcked = false
    const resolvePacks = () => {
      if (packsAcked) return
      packsAcked = true
      const fn = ackPacks
      ackPacks = null
      fn?.()
    }
    // Hand down the page's compiled WebAssembly.Module right away when available so workers instantiate immediately
    // with zero re-fetch and zero re-compile, without waiting for kerbs.bin / bridges.bin / manifest.json.
    let sentWasm = false
    const rejected = source?.rejected
    const active = source?.module ?? boot.module
    const activeURL = source?.module ? source.url : boot.url
    const modPromise = active ? Promise.resolve(active) : cache.compiledCore()
    if (rejected && cache.stockURL) {
      sentWasm = true
      void recoveryModule(rejected).then(
        result => { if (!terminated) worker.postMessage(result) },
        err => { if (!terminated) worker.dispatchEvent(new ErrorEvent('error', { message: String(err) })) },
      )
    } else if (modPromise) {
      sentWasm = true
      void modPromise.then(
        (wasm) => { if (!terminated) worker.postMessage({ wasm, build: activeURL ? buildOf(activeURL) : 'stock' }) },
        () => { if (!terminated) worker.postMessage({ wasm: null }) },
      )
    }
    port1.onmessage = async (m: MessageEvent<{ id: number; level: number; key: string; consumer?: string } | { id: number; landmark: number; minStep: number } | { id: number; rules: true } | { build: string } | { memory: number } | { pong: number } | { packsApplied: true }>) => {
      entry.owed = false; entry.missed = 0
      if ('packsApplied' in m.data) { resolvePacks(); return }
      if ('build' in m.data) { entry.build = m.data.build; workersChanged(); return }
      if ('pong' in m.data) return
      if ('memory' in m.data) { entry.memory.bytes = m.data.memory; return }
      if ('landmark' in m.data) {
        const { id, landmark, minStep } = m.data
        try {
          const body = await getLandmarkPack(landmark, minStep)
          port1.postMessage({ id, body } satisfies Said, body ? [body] : [])
        } catch (e) { port1.postMessage({ id, error: String((e as Error).message ?? e) } satisfies Said) }
        return
      }
      if ('rules' in m.data) {
        const { id } = m.data
        try { port1.postMessage({ id, body: await streamedRules() } satisfies Said) }
        catch (e) { port1.postMessage({ id, error: String((e as Error).message ?? e) } satisfies Said) }
        return
      }
      const { id, level, key } = m.data
      try {
        const { body, release } = await acquireTile(level, key, false, m.data.consumer)
        if (body instanceof ArrayBuffer && body.byteLength >= LARGE_TILE_CLONE_BYTES) {
          replyLargeTile(port1, id, body, release, () => terminated)
        } else {
          try { port1.postMessage({ id, body } satisfies Said) } finally { release() }
        }
      } catch (e) { port1.postMessage({ id, error: String((e as Error).message ?? e) } satisfies Said) }
    }
    const give = (levels: Level[], h: Landmark[], sq: TileBuffer | null, kb: TileBuffer | null, br: TileBuffer | null, lm: TileBuffer | null, lmBoxes: LandmarkBox[] | null, tn: TileBuffer | null, rl: TileBuffer | null, shelf: string | undefined, ackPacks: boolean) =>
      worker.postMessage({ tiles: port2, ...(ackPacks ? { ackPacks: true } : {}), ...(sentWasm ? {} : { wasm: null }), levels, keep: HOLD.keep, heroes: h, squares: sq, kerbs: kb, bridges: br, landmarks: lm, landmarkBoxes: lmBoxes, tunnels: tn, rules: rl, buildingRules: packs.buildingRules, generated: packs.generated, buildingInputs: packs.buildingInputs, buildingShelf: shelf }, [port2])
    // Hand levels, landmarks, marked squares, surveyed kerbs, bridges, streamed landmark/tunnel/rule packs once from the page so workers never duplicate /bay/ fetches (#82, #228, #1505).
    // Start the 1 Hz ping watchdog only after `port2` is transferred so slow bootstrap or metadata fetches never kill healthy workers (#330).
    // On non-isolated phones (`!canShareBuffer()`), serialize the static-pack structured-clone handoff one worker
    // at a time so workers never clone large packs simultaneously onto the boot peak (#1659).
    const serializePhoneHandoff = env.owns && env.DEVICE === 'phone' && !canShareBuffer() && typeof document !== 'undefined'
    mainPackReleaseGuard.beginHandoff()
    const runHandoff = async () => {
      try {
        const [levels, h, sq, kb, br, lm, lmBoxes, tn, rl, shelf] = await Promise.all([
          env.STREAM ? where().then((s) => s.levels, () => LEVELS) : Promise.resolve(LEVELS),
          env.ON ? heroes() : Promise.resolve([]),
          env.ON && FRAME === '10n4250' ? markedSquares() : Promise.resolve(null),
          env.ON && FRAME === '10n4250' ? surveyedKerbs() : Promise.resolve(null),
          env.ON && FRAME === '10n4250' ? surveyedBridges() : Promise.resolve(null),
          env.ON && FRAME === '10n4250' ? streamedLandmarks() : Promise.resolve(null),
          env.ON && FRAME === '10n4250' ? landmarkDemandBoxes() : Promise.resolve(null),
          env.ON && FRAME === '10n4250' ? streamedTunnels() : Promise.resolve(null),
          env.ON && FRAME === '10n4250' ? streamedRules() : Promise.resolve(null),
          packs.shelf(),
        ])
        if (terminated) return
        give(levels, h, sq, kb, br, lm, lmBoxes, tn, rl, shelf, serializePhoneHandoff)
        // Silence is counted in pings gone unanswered, a second apart, not in time: a page whose timers slept (a tab in the
        // background) or whose own thread stalled sends none meanwhile, so it does not take its workers for gone.
        ping = setInterval(() => { if (entry.owed) entry.missed++; entry.owed = true; port1.postMessage({ ping: 1 }) }, 1000)
        if (serializePhoneHandoff && !packsAcked && !terminated && lm && lm.byteLength > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => { ackPacks = null; resolve() }, 1500)
            ackPacks = () => { clearTimeout(timer); resolve() }
          })
        }
      } catch (err) {
        // Failed release or rules fetch. Never leave a worker waiting
        // indefinitely for a port that it cannot receive.
        if (!terminated) {
          worker.terminate()
          worker.dispatchEvent(new ErrorEvent('error', { message: String(err) }))
        }
      } finally {
        mainPackReleaseGuard.endHandoff()
      }
    }
    if (serializePhoneHandoff) {
      const next = phoneShareChain.then(runHandoff, runHandoff)
      phoneShareChain = next.catch(() => {})
    } else {
      void runHandoff()
    }
    sharing.set(worker, entry)
    workersChanged()
    // Let go of with the worker.
    const end = worker.terminate.bind(worker)
    ending.set(worker, end)
    worker.terminate = () => { terminated = true; resolvePacks(); if (ping !== null) { clearInterval(ping); ping = null } sharing.delete(worker); movers.delete(worker); port1.close(); end(); workersChanged() }
    return worker
  }
  const ending = new WeakMap<Worker, () => void>()
  /** For the checks: ends a worker as a tab out of memory would, without a word and still watched, so the page must find it gone. */
  const end = (worker: Worker | null | undefined) => { if (worker) ending.get(worker)?.() }
  const sharing = new Map<Worker, { port: MessagePort; build: string; memory: { bytes: number }; owed: boolean; missed: number }>()
  // Defer until the caller has installed or removed the worker in its pool.
  const workerBuilds = new EventTarget()
  let queuedBuildNotice = false
  function workersChanged() {
    if (queuedBuildNotice || !WORLD) return
    queuedBuildNotice = true
    queueMicrotask(() => { queuedBuildNotice = false; workerBuilds.dispatchEvent(new Event('change')) })
  }
  const workerBuild = (worker: Worker | null) => worker ? sharing.get(worker)?.build ?? 'pending' : 'idle'

  /** How long a worker given a port (`share`) has said nothing, ms: a second for each ping it has let pass. */
  const silent = (worker: Worker | null): number => { const e = worker && sharing.get(worker); return e ? e.missed * 1000 : 0 }
  /** What every core holds, in bytes of its memory (#450): the page's own and each worker's, as each last said. */
  async function memory(): Promise<{ page: number; workers: number[]; tiles: number }> {
    for (const s of sharing.values()) s.port.postMessage({ memory: true })
    await pause(150)
    while (tiles.packing) await tiles.packing
    return { page: opened.reduce((n, c) => n + c.memory.buffer.byteLength, 0), workers: [...sharing.values()].map((s) => s.memory.bytes), tiles: tiles.total }
  }

  return { share, end, workerBuilds, workerBuild, silent, memory }
}
