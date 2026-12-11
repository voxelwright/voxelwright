// The app shell (#1367): one page for the game (`/`) and the Studio (`/studio`, `/studio/podium`, `/studio/audio`,
// `/studio/finish`, `/studio/ui-kit`), switching between them without a page load.
//
//   - A route table maps each path to a mode. Each mode names the packs it needs. Moving between modes fetches only the
//     packs the next mode is missing (the delta) and frees the heavy packs it does not need.
//   - Each mode keeps one contract: `mount(scope)`, `unmount()`, `disposeGpuResources()`. The scope a mode is mounted
//     with owns its rAF callbacks, its event listeners and the GPU buffers and textures it tracks. Unmounting ends
//     the callbacks, removes the listeners and `.destroy()`s whatever is still tracked, so a mode cannot leak them.
//   - A transition runs in a fixed order: fetch the light packs while the outgoing mode still runs, then unmount it
//     and free its heavy packs, then fetch the incoming heavy packs, then mount. The SF world and the Podium are never
//     held at once, which keeps a phone inside WebKit's per-tab memory limit (#544).
//   - Cancel (the strip's key, or Esc) stops a transition. Before the outgoing mode is unmounted it simply stays.
//     After that, the shell runs the transition back and remounts the outgoing mode. A failure does the same. If the
//     way back fails too, the page loads the outgoing route, so a failed transition never passes for a finished one.
//   - The URL moves with `history.pushState()` only once the new mode is mounted. Back and Forward (`popstate`) run
//     the same transition. One that is cancelled or fails puts the old path back with `replaceState`, which fires no
//     second `popstate`.
//   - A transition carries a generation number and an AbortController. A pack or mount that resolves after Cancel,
//     Back or a newer navigation cannot mount anything. A newer navigation cancels the running one and then runs.
//
// The module touches no `document`, `window` or `location` at import time. Everything it reads is injected, so
// `node test/app-shell.mjs` drives it in plain Node. Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { applyHardwareBuild, loadHardwareBuild } from '../kit/src/core/hardware-theme.js'
import type { KeyGate } from './key-gate.ts'

// ── Routes ──

export type ModeId = 'game' | 'studio-hub' | 'podium' | 'audio' | 'finish' | 'ui-kit'

export interface ShellRoute {
  readonly path: string
  readonly mode: ModeId
  /** The place's name on the transition strip. */
  readonly label: string
}

export const SHELL_ROUTES: readonly ShellRoute[] = Object.freeze([
  { path: '/', mode: 'game', label: 'SAN FRANCISCO' },
  { path: '/studio', mode: 'studio-hub', label: 'STUDIO · VWS-01' },
  { path: '/studio/podium', mode: 'podium', label: 'PODIUM-01' },
  { path: '/studio/audio', mode: 'audio', label: 'AUDIO-03' },
  { path: '/studio/finish', mode: 'finish', label: 'FINISH & FITTINGS' },
  { path: '/studio/ui-kit', mode: 'ui-kit', label: 'UI KIT' },
])

/** A path as the route table spells it: no trailing slash, no repeated slashes, `/index.html` as `/`. */
export function normalisePath(pathname: string): string {
  let p = ('/' + (pathname || '/')).replace(/\/{2,}/g, '/')
  p = p.replace(/\/index\.html$/, '/')
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p || '/'
}

/** The route a path is, or null (`/studio/bootstrap` and any other path the shell does not own). */
export function routeForPath(pathname: string): ShellRoute | null {
  const p = normalisePath(pathname)
  return SHELL_ROUTES.find(r => r.path === p) ?? null
}

export function routeOf(mode: ModeId): ShellRoute {
  const route = SHELL_ROUTES.find(r => r.mode === mode)
  if (!route) throw new Error(`app-shell: no route for mode ${mode}`)
  return route
}

// ── Packs ──

export type PackId =
  | 'ui-core' | 'studio-hub' | 'studio-finish' | 'studio-audio' | 'studio-podium' | 'studio-ui-kit'
  | 'sf-world-core' | 'sf-city-chunks'

export interface PackSpec {
  readonly id: PackId
  /** Heavy packs (GPU-resident worlds and meshes) are freed when the next mode does not need them; light ones stay warm. */
  readonly heavy: boolean
  /** Part of the SF world: a cold Studio boot must never ask for one. */
  readonly world: boolean
}

export const PACKS: Readonly<Record<PackId, PackSpec>> = Object.freeze({
  'ui-core': { id: 'ui-core', heavy: false, world: false },
  'studio-hub': { id: 'studio-hub', heavy: false, world: false },
  'studio-finish': { id: 'studio-finish', heavy: false, world: false },
  'studio-audio': { id: 'studio-audio', heavy: false, world: false },
  'studio-ui-kit': { id: 'studio-ui-kit', heavy: false, world: false },
  'studio-podium': { id: 'studio-podium', heavy: true, world: false },
  'sf-world-core': { id: 'sf-world-core', heavy: true, world: true },
  'sf-city-chunks': { id: 'sf-city-chunks', heavy: true, world: true },
})

/** What each mode needs, in load order. */
export const MODE_PACKS: Readonly<Record<ModeId, readonly PackId[]>> = Object.freeze({
  game: ['ui-core', 'sf-world-core', 'sf-city-chunks'],
  'studio-hub': ['ui-core', 'studio-hub'],
  podium: ['ui-core', 'studio-podium'],
  audio: ['ui-core', 'studio-audio'],
  finish: ['ui-core', 'studio-finish'],
  'ui-kit': ['ui-core', 'studio-ui-kit'],
})

/** The packs a cold visit to `pathname` loads: its own mode's and nothing else (the game's for a path the shell does not own). */
export function coldBootPacks(pathname: string): PackId[] {
  return [...MODE_PACKS[routeForPath(pathname)?.mode ?? 'game']]
}

export interface DeltaPlan {
  /** Missing light packs, fetched while the outgoing mode still runs. */
  readonly light: PackId[]
  /** Missing heavy packs, fetched only after the outgoing mode's heavy packs are freed. */
  readonly heavy: PackId[]
  /** Warm heavy packs the next mode does not need. */
  readonly release: PackId[]
  /** Warm packs that stay. */
  readonly keep: PackId[]
}

export function planDelta(warm: Iterable<PackId>, to: ModeId): DeltaPlan {
  const have = new Set(warm)
  const need = MODE_PACKS[to]
  const missing = need.filter(p => !have.has(p))
  const release = [...have].filter(p => PACKS[p].heavy && !need.includes(p))
  return {
    light: missing.filter(p => !PACKS[p].heavy),
    heavy: missing.filter(p => PACKS[p].heavy),
    release,
    keep: [...have].filter(p => !release.includes(p)),
  }
}

export interface PackLoader {
  /** Fetches and uploads a pack. It should stop on `signal`; the shell stops waiting on it either way. */
  load(pack: PackId, o: { signal: AbortSignal; progress(fraction: number): void }): Promise<void>
  /** Frees what the pack holds. False when it cannot: the pack stays resident and is reported as parked. */
  release(pack: PackId): boolean
}

/** What the Debug telemetry says of a pack. `parked`: its mode is gone but its memory is still held. */
export type PackState = 'warm' | 'streaming' | 'released' | 'parked'

export const PACK_STATE_TEXT: Readonly<Record<PackState, string>> = Object.freeze({
  warm: 'WARM IN VRAM',
  streaming: 'STREAMING DELTA',
  released: 'RELEASED',
  parked: 'PARKED · STILL IN VRAM',
})

// ── GPU ledger ──

export interface Destroyable { destroy(): void }

/** Every GPU buffer and texture a mode tracks, by owner, so the shell can destroy what a mode's own dispose missed. */
export interface GpuLedger {
  track<T extends Destroyable>(owner: ModeId, resource: T, bytes?: number): T
  untrack(owner: ModeId, resource: Destroyable): void
  /** Destroys everything `owner` still holds. Returns how many it destroyed and their bytes. */
  release(owner: ModeId): { count: number; bytes: number }
  live(owner?: ModeId): number
  bytes(owner?: ModeId): number
}

export function createGpuLedger(): GpuLedger {
  const held = new Map<ModeId, Map<Destroyable, number>>()
  const all = (owner?: ModeId) => owner ? [held.get(owner) ?? new Map<Destroyable, number>()] : [...held.values()]
  return {
    track(owner, resource, bytes = 0) {
      let m = held.get(owner)
      if (!m) held.set(owner, m = new Map())
      m.set(resource, bytes)
      return resource
    },
    untrack(owner, resource) { held.get(owner)?.delete(resource) },
    release(owner) {
      const m = held.get(owner)
      let count = 0, bytes = 0
      if (!m) return { count, bytes }
      for (const [res, b] of m) {
        try { res.destroy() } catch (e) { console.warn(`app-shell: destroying a ${owner} resource failed`, e) }
        count++
        bytes += b
      }
      m.clear()
      return { count, bytes }
    },
    live: (owner) => all(owner).reduce((n, m) => n + m.size, 0),
    bytes: (owner) => all(owner).reduce((n, m) => n + [...m.values()].reduce((a, b) => a + b, 0), 0),
  }
}

// ── Modes ──

export interface ListenTarget {
  addEventListener(type: string, fn: (e: never) => void, opts?: boolean | AddEventListenerOptions): void
  removeEventListener(type: string, fn: (e: never) => void, opts?: boolean | EventListenerOptions): void
}

/** What a mode is mounted with. Everything it registers here ends when it is unmounted. */
export interface ModeScope {
  readonly mode: ModeId
  /** The mode it came from (null on a cold boot). */
  readonly from: ModeId | null
  /** Aborted when the mode is unmounted, or when the transition mounting it is cancelled. */
  readonly signal: AbortSignal
  /** Tracks a GPU buffer or texture; it is destroyed on unmount unless the mode untracks it first. */
  track<T extends Destroyable>(resource: T, bytes?: number): T
  /** Calls `fn` every animation frame while the mode is mounted. All modes share one rAF loop. */
  frame(fn: (now: number) => void): void
  /** Adds a listener that is removed on unmount. */
  listen<E>(target: ListenTarget, type: string, fn: (e: E) => void, opts?: boolean | AddEventListenerOptions): void
}

export interface AppMode {
  mount(scope: ModeScope): void | Promise<void>
  /** Stops the mode: hides its surfaces, stops its sounds. Its scope's callbacks and listeners end with it. */
  unmount(): void
  /** Destroys the GPU buffers and textures the mode made outside its scope's ledger. */
  disposeGpuResources(): void
}

export type ModeFactory = () => AppMode | Promise<AppMode>

// ── The shell ──

export type ShellPhase = 'idle' | 'streaming' | 'releasing' | 'mounting' | 'rolling-back'
export type ShellOutcome = 'done' | 'cancelled' | 'failed' | 'same' | 'unknown' | 'page-load' | 'superseded'

export interface ShellStatus {
  readonly phase: ShellPhase
  readonly from: ModeId | null
  readonly to: ModeId | null
  /** 0–100, whole. */
  readonly percent: number
  /** Whether Cancel does anything now (not while rolling back). */
  readonly cancellable: boolean
  /** How the last transition ended. */
  readonly outcome: ShellOutcome | null
  readonly packs: ReadonlyMap<PackId, PackState>
}

export interface ShellHistory {
  pushState(data: unknown, unused: string, url: string): void
  replaceState(data: unknown, unused: string, url: string): void
}
export interface ShellLocation {
  readonly pathname: string
  readonly search: string
  assign(url: string): void
}

export interface ShellEnv {
  history: ShellHistory
  location: ShellLocation
  /** Where `popstate` arrives (the window). */
  events: ListenTarget
  loader: PackLoader
  raf?: (fn: (now: number) => void) => number
  caf?: (id: number) => void
  onStatus?: (status: ShellStatus) => void
  /** How long a heavy pack waits for abandoned loads to finish (default 10 s). */
  settleMs?: number
  /**
   * Where the game lives on this page (default `/`). The dev server serves it at other paths (`/city`): pushing the
   * game pushes this path, and Back to it, or to any path the shell does not own, goes to the game.
   */
  gamePath?: string
  warn?: (...args: unknown[]) => void
}

export interface AppShell {
  register(mode: ModeId, factory: ModeFactory): void
  has(mode: ModeId): boolean
  /** Declares the mode already running (the game, which main.ts boots itself) with its packs warm. */
  adopt(mode: ModeId, warm?: readonly PackId[]): Promise<void>
  /** Cold boot: loads and mounts the mode for the current path, fetching only its packs. */
  start(): Promise<ShellOutcome>
  /** Goes to `path` and pushes it into the history once there. */
  navigate(path: string): Promise<ShellOutcome>
  /** Stops the running transition. False when there is none, or it is already rolling back. */
  cancel(): boolean
  status(): ShellStatus
  current(): ModeId | null
  readonly ledger: GpuLedger
  /** Live frame callbacks and scope listeners, whether a rAF is pending, and mounts so far: for leak checks. */
  counts(): { frames: number; listeners: number; rafPending: boolean; mounts: number }
  dispose(): void
}

class Cancelled extends Error { constructor() { super('transition cancelled'); this.name = 'AbortError' } }

/** Resolves with `p`, or rejects as soon as `signal` aborts, whichever comes first. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Cancelled())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Cancelled())
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(v => { signal.removeEventListener('abort', onAbort); resolve(v) }, e => { signal.removeEventListener('abort', onAbort); reject(e) })
  })
}

interface Mounted {
  mode: ModeId
  instance: AppMode
  ctrl: AbortController
  frames: Set<(now: number) => void>
  listeners: (() => void)[]
}

interface Running {
  gen: number
  ctrl: AbortController
  from: ModeId | null
  to: ModeId
  how: 'push' | 'pop' | 'boot'
  done: Promise<ShellOutcome>
}

export function createAppShell(env: ShellEnv): AppShell {
  const warn = env.warn ?? ((...a: unknown[]) => console.warn(...a))
  const factories = new Map<ModeId, ModeFactory>()
  const instances = new Map<ModeId, Promise<AppMode>>()
  const ledger = createGpuLedger()
  const warm = new Set<PackId>()
  const packState = new Map<PackId, PackState>()
  let mounted: Mounted | null = null
  let running: Running | null = null
  let pending: { route: ShellRoute; how: 'push' | 'pop'; repairOnSame: boolean; resolve(o: ShellOutcome): void } | null = null
  let generation = 0
  let mounts = 0
  let disposed = false
  let nextLoadToken = 0
  const packLoadToken = new Map<PackId, number>()

  let phase: ShellPhase = 'idle'
  let percent = 0
  let outcome: ShellOutcome | null = null
  let units = 1, unitsDone = 0, unitPart = 0
  const status = (): ShellStatus => ({
    phase, from: running?.from ?? null, to: running?.to ?? null, percent,
    cancellable: running !== null && phase !== 'rolling-back' && !running.ctrl.signal.aborted, outcome,
    packs: new Map(packState),
  })
  const emit = () => { try { env.onStatus?.(status()) } catch (e) { warn('app-shell: status listener failed', e) } }
  const setPhase = (p: ShellPhase) => { phase = p; emit() }
  const progress = () => {
    percent = Math.max(0, Math.min(100, Math.round(100 * (unitsDone + unitPart) / Math.max(1, units))))
    emit()
  }
  const finishUnit = () => { unitsDone++; unitPart = 0; progress() }

  // One rAF loop for every mounted mode's frame callbacks; it stops when none is left.
  let rafId: number | null = null
  const tick = (now: number) => {
    rafId = null
    if (!mounted || mounted.frames.size === 0) return
    for (const fn of [...mounted.frames]) {
      try { fn(now) } catch (e) { warn(`app-shell: ${mounted.mode} frame failed`, e) }
    }
    if (rafId === null && mounted && mounted.frames.size > 0 && env.raf) rafId = env.raf(tick)
  }
  const wakeLoop = () => {
    if (rafId !== null || !env.raf || !mounted || mounted.frames.size === 0) return
    rafId = env.raf(tick)
  }
  const stopLoop = () => {
    if (rafId !== null) env.caf?.(rafId)
    rafId = null
  }

  const instance = (mode: ModeId): Promise<AppMode> => {
    let p = instances.get(mode)
    if (!p) {
      const f = factories.get(mode)
      if (!f) return Promise.reject(new Error(`app-shell: no mode registered for ${mode}`))
      p = Promise.resolve().then(f)
      instances.set(mode, p)
      p.catch(() => { if (instances.get(mode) === p) instances.delete(mode) })
    }
    return p
  }

  const mountMode = async (mode: ModeId, from: ModeId | null, signal: AbortSignal): Promise<void> => {
    const inst = await raceAbort(instance(mode), signal)
    const ctrl = new AbortController()
    const m: Mounted = { mode, instance: inst, ctrl, frames: new Set(), listeners: [] }
    const onOuter = () => ctrl.abort()
    signal.addEventListener('abort', onOuter, { once: true })
    const scope: ModeScope = {
      mode, from, signal: ctrl.signal,
      track: (res, bytes) => {
        if (ctrl.signal.aborted) {
          try { res.destroy() } catch (e) { warn(`app-shell: destroying a late ${mode} resource failed`, e) }
          return res
        }
        return ledger.track(mode, res, bytes)
      },
      frame: (fn) => {
        if (ctrl.signal.aborted) return
        m.frames.add(fn)
        if (mounted === m) wakeLoop()
      },
      listen: (target, type, fn, opts) => {
        if (ctrl.signal.aborted) return
        const f = fn as (e: never) => void
        target.addEventListener(type, f, opts)
        m.listeners.push(() => target.removeEventListener(type, f, opts))
      },
    }
    if (mounted) throw new Error(`app-shell: mounting ${mode} while ${mounted.mode} is mounted`)
    mounted = m
    mounts++
    try {
      await raceAbort(Promise.resolve().then(() => inst.mount(scope)), signal)
    } catch (e) {
      teardown()
      throw e
    } finally {
      signal.removeEventListener('abort', onOuter)
    }
    wakeLoop()
  }

  /** Unmounts the mounted mode and frees everything it held: frames, listeners, its own GPU dispose, the ledger. */
  const teardown = (): ModeId | null => {
    const m = mounted
    if (!m) return null
    mounted = null
    stopLoop()
    m.ctrl.abort()
    m.frames.clear()
    for (const off of m.listeners.splice(0)) { try { off() } catch (e) { warn('app-shell: removing a listener failed', e) } }
    try { m.instance.unmount() } catch (e) { warn(`app-shell: ${m.mode} unmount failed`, e) }
    try { m.instance.disposeGpuResources() } catch (e) { warn(`app-shell: ${m.mode} GPU dispose failed`, e) }
    ledger.release(m.mode)
    return m.mode
  }

  const releasePacks = (packs: readonly PackId[]) => {
    for (const p of packs) {
      let freed = false
      try { freed = env.loader.release(p) } catch (e) { warn(`app-shell: releasing ${p} failed`, e) }
      if (freed) { warm.delete(p); packState.set(p, 'released') } else packState.set(p, 'parked')
    }
    emit()
  }

  // Loads the shell stopped waiting on (after Cancel or a newer navigation) that have not finished yet. A heavy pack
  // waits for them, so a late SF world cannot land beside a Podium. A loader that ignores its signal is waited on for
  // `settleMs` at most, counted once per load: the way back and each heavy pack on it share that one deadline.
  const inflight = new Set<Promise<unknown>>()
  const settleMs = env.settleMs ?? 10_000
  const deadlines = new WeakMap<Promise<unknown>, Promise<void>>()
  const settledOrLate = (load: Promise<unknown>): Promise<void> => {
    let d = deadlines.get(load)
    if (!d) {
      d = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, settleMs)
        const done = () => { clearTimeout(timer); resolve() }
        void load.then(done, done)
      })
      deadlines.set(load, d)
    }
    return d
  }
  const waitInflight = async () => { await Promise.all([...inflight].map(settledOrLate)) }

  const loadPacks = async (packs: readonly PackId[], signal: AbortSignal, counted: boolean) => {
    for (const p of packs) {
      if (PACKS[p].heavy) await waitInflight()
      if (warm.has(p)) { if (counted) finishUnit(); continue }
      const was = packState.get(p)
      packState.set(p, 'streaming')
      emit()
      const loadToken = ++nextLoadToken
      packLoadToken.set(p, loadToken)
      const loading = Promise.resolve().then(() => env.loader.load(p, {
        signal,
        progress: (f) => { if (counted && !signal.aborted) { unitPart = Math.max(0, Math.min(1, f)); progress() } },
      }))
      // A pack that finishes after the shell stopped waiting is kept warm only if the mode now mounted needs it.
      // Guard by loadToken so an abandoned load never frees a pack already re-acquired by a newer transition.
      const settled = loading.then(() => {
        if (!signal.aborted) return
        if (packLoadToken.get(p) !== loadToken) return
        const neededByMounted = mounted ? MODE_PACKS[mounted.mode].includes(p) : false
        const neededByRunning = running ? MODE_PACKS[running.to].includes(p) : false
        if (PACKS[p].heavy && !neededByMounted && !neededByRunning) {
          try { env.loader.release(p) } catch { /* reported on the next release */ }
        } else {
          warm.add(p)
          packState.set(p, 'warm')
        }
      }, () => {})
      inflight.add(settled)
      void settled.then(() => { inflight.delete(settled) })
      try {
        await raceAbort(loading, signal)
      } catch (e) {
        if (was) packState.set(p, was); else packState.delete(p)
        emit()
        throw e
      }
      warm.add(p)
      packState.set(p, 'warm')
      if (counted) finishUnit(); else emit()
    }
  }

  const gamePath = env.gamePath ?? '/'
  const urlFor = (route: ShellRoute) => (route.mode === 'game' ? gamePath : route.path) + (env.location.search ?? '')
  const isCancel = (e: unknown) => e instanceof Cancelled || (e as { name?: string } | null)?.name === 'AbortError'

  const run = async (r: Running, route: ShellRoute): Promise<ShellOutcome> => {
    const { ctrl, gen } = r
    const from = mounted?.mode ?? null
    const signal = ctrl.signal
    const live = () => { if (signal.aborted || gen !== generation) throw new Cancelled() }
    const plan = planDelta(warm, route.mode)
    units = plan.light.length + plan.heavy.length + 2
    unitsDone = 0; unitPart = 0; percent = 0; outcome = null
    let releasedOrigin = false
    try {
      setPhase('streaming')
      await raceAbort(instance(route.mode), signal)
      live()
      await loadPacks(plan.light, signal, true)
      live()
      setPhase('releasing')
      releasedOrigin = true
      teardown()
      releasePacks(plan.release)
      finishUnit()
      setPhase('streaming')
      await loadPacks(plan.heavy, signal, true)
      live()
      setPhase('mounting')
      await mountMode(route.mode, from, signal)
      if (signal.aborted || gen !== generation) { teardown(); throw new Cancelled() }
      finishUnit()
      if (r.how === 'push') env.history.pushState({ vwShell: route.mode }, '', urlFor(route))
      return 'done'
    } catch (e) {
      const cancelled = isCancel(e)
      if (!cancelled) warn(`app-shell: going to ${route.path} failed`, e)
      const result: ShellOutcome = cancelled ? 'cancelled' : 'failed'
      const shouldRepairNow = r.how === 'pop' && !pending && from !== null
      if (r.how === 'pop' && pending) pending.repairOnSame = true
      if (!releasedOrigin || from === null) {
        if (shouldRepairNow) env.history.replaceState({ vwShell: from }, '', urlFor(routeOf(from)))
        return result
      }
      // The outgoing mode is gone: run the transition back to it. Cancel does nothing while this runs.
      setPhase('rolling-back')
      try {
        teardown()
        await waitInflight()
        const back = planDelta(warm, from)
        releasePacks(back.release)
        const never = new AbortController().signal
        await loadPacks([...back.light, ...back.heavy], never, false)
        await mountMode(from, route.mode, never)
      } catch (e2) {
        warn(`app-shell: could not return to ${from}; loading its page`, e2)
        env.location.assign(urlFor(routeOf(from)))
        return 'failed'
      }
      if (r.how === 'pop' && !pending) env.history.replaceState({ vwShell: from }, '', urlFor(routeOf(from)))
      else if (r.how === 'pop' && pending) pending.repairOnSame = true
      return result
    }
  }

  const begin = (route: ShellRoute, how: 'push' | 'pop' | 'boot', repairOnFail = false): Promise<ShellOutcome> => {
    const gen = ++generation
    const ctrl = new AbortController()
    const from = mounted?.mode ?? null
    const r: Running = { gen, ctrl, from, to: route.mode, how, done: Promise.resolve('done' as ShellOutcome) }
    running = r
    r.done = run(r, route).then((o) => {
      if (running === r) running = null
      outcome = o
      phase = 'idle'
      if (o === 'done') percent = 100
      if (o !== 'done' && repairOnFail && !pending && mounted) {
        env.history.replaceState({ vwShell: mounted.mode }, '', urlFor(routeOf(mounted.mode)))
      }
      emit()
      const next = pending
      pending = null
      if (next && !disposed) {
        if (mounted?.mode === next.route.mode) {
          if (next.repairOnSame && next.how === 'push') {
            env.history.replaceState({ vwShell: mounted.mode }, '', urlFor(routeOf(mounted.mode)))
          }
          next.resolve('same')
        } else {
          begin(next.route, next.how, next.repairOnSame).then(next.resolve)
        }
      }
      return o
    })
    return r.done
  }

  const request = (route: ShellRoute, how: 'push' | 'pop'): Promise<ShellOutcome> => {
    if (running) {
      if (running.to === route.mode && !running.ctrl.signal.aborted) {
        // Browser Back/Forward already moved history; do not push a duplicate entry on top of it.
        if (how === 'pop' && running.how === 'push') running.how = 'pop'
        return running.done
      }
      const carryRepair = pending?.repairOnSame || running.how === 'pop'
      if (pending) pending.resolve('superseded')
      return new Promise<ShellOutcome>((resolve) => {
        pending = { route, how, repairOnSame: carryRepair, resolve }
        running?.ctrl.abort()
      })
    }
    if (mounted?.mode === route.mode) return Promise.resolve('same')
    return begin(route, how)
  }

  const onPop = () => {
    const route = routeForPath(env.location.pathname) ?? routeOf('game')
    if (!factories.has(route.mode)) { env.location.assign(env.location.pathname + env.location.search); return }
    if (!running && mounted?.mode === route.mode) return
    void request(route, 'pop')
  }
  env.events.addEventListener('popstate', onPop as (e: never) => void)

  return {
    ledger,
    register(mode, factory) { factories.set(mode, factory); instances.delete(mode) },
    has: (mode) => factories.has(mode),
    async adopt(mode, packs = MODE_PACKS[mode]) {
      if (mounted) throw new Error(`app-shell: ${mounted.mode} is already mounted`)
      for (const p of packs) { warm.add(p); packState.set(p, 'warm') }
      await mountMode(mode, null, new AbortController().signal)
      emit()
    },
    start() {
      const route = routeForPath(env.location.pathname) ?? routeOf('game')
      if (!factories.has(route.mode)) return Promise.resolve('unknown' as ShellOutcome)
      if (mounted) return Promise.resolve(mounted.mode === route.mode ? 'same' as ShellOutcome : request(route, 'pop'))
      return begin(route, 'boot')
    },
    navigate(path) {
      const route = routeForPath(path)
      if (!route) return Promise.resolve('unknown')
      if (!factories.has(route.mode)) { env.location.assign(urlFor(route)); return Promise.resolve('page-load') }
      return request(route, 'push')
    },
    cancel() {
      if (!running || phase === 'rolling-back' || running.ctrl.signal.aborted) return false
      if (pending) { pending.resolve('superseded'); pending = null }
      running.ctrl.abort()
      emit()
      return true
    },
    status,
    current: () => mounted?.mode ?? null,
    counts: () => ({ frames: mounted?.frames.size ?? 0, listeners: mounted?.listeners.length ?? 0, rafPending: rafId !== null, mounts }),
    dispose() {
      disposed = true
      running?.ctrl.abort()
      env.events.removeEventListener('popstate', onPop as (e: never) => void)
      teardown()
    },
  }
}

// ── The transition strip (#1367, reference 43) ──
//
// A compact hardware module in the bottom-right corner: where you are leaving, chevron LEDs, where you are going; a
// recessed segmented LED bar beside an amber readout; and a sculpted Cancel key with a carved ESC in its top-left
// corner (no ESC on touch). It wears the player's Finish & Fittings build. The pack telemetry (WARM IN VRAM,
// RELEASED, STREAMING DELTA) is drawn only when the Debug telemetry is on.

export const STRIP_SEGMENTS = 24
export const STRIP_CHEVRONS = 10

export interface StripView {
  readonly visible: boolean
  readonly fromLabel: string
  readonly toLabel: string
  readonly percent: number
  readonly lit: number
  readonly cancellable: boolean
  /** Whether the transition is running back to where it started (after Cancel, or a failure). */
  readonly returning: boolean
  /** Null unless the Debug telemetry is on. */
  readonly telemetry: readonly { pack: PackId; state: string }[] | null
  readonly touch: boolean
}

export function stripView(s: ShellStatus, o: { telemetry: boolean; touch: boolean }): StripView {
  const returning = s.phase === 'rolling-back'
  const from = s.from ? routeOf(s.from).label : ''
  const to = s.to ? routeOf(s.to).label : ''
  return {
    visible: s.phase !== 'idle' && s.to !== null,
    fromLabel: returning ? to : from,
    toLabel: returning ? from : to,
    percent: s.percent,
    lit: Math.round(STRIP_SEGMENTS * s.percent / 100),
    cancellable: s.cancellable,
    returning,
    telemetry: o.telemetry ? [...s.packs].map(([pack, st]) => ({ pack, state: PACK_STATE_TEXT[st] })) : null,
    touch: o.touch,
  }
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function stripMarkup(v: StripView): string {
  const segs = Array.from({ length: STRIP_SEGMENTS }, (_, i) => `<i${i < v.lit ? ' data-on' : ''}></i>`).join('')
  const chevrons = Array.from({ length: STRIP_CHEVRONS }, () => '<i></i>').join('')
  const legend = v.touch ? '' : '<kbd class="vx-shell-legend" aria-hidden="true">ESC</kbd>'
  const telemetry = v.telemetry
    ? `<dl class="vx-shell-telemetry" data-shell-telemetry>${v.telemetry.map(t => `<dt>${esc(t.pack)}</dt><dd>${esc(t.state)}</dd>`).join('')}</dl>`
    : ''
  return `<div class="vx-shell-route">
    <span class="vx-shell-from vx-oled">${esc(v.fromLabel)}</span>
    <span class="vx-shell-chevrons" aria-hidden="true">${chevrons}</span>
    <span class="vx-shell-to vx-oled">${esc(v.toLabel)}</span>
  </div>
  <div class="vx-shell-meter">
    <span class="vx-shell-bar" role="progressbar" aria-label="Loading" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v.percent}">${segs}</span>
    <output class="vx-shell-pct vx-oled">${v.percent}%</output>
    <button class="vx-hw-key vx-shell-cancel" type="button" aria-keyshortcuts="Escape"${v.cancellable ? '' : ' disabled'}>${legend}<span>Cancel</span></button>
  </div>${telemetry}`
}

export const SHELL_STRIP_CSS = `
.vx-shell-strip {
  position: fixed;
  inset-block-end: max(16px, env(safe-area-inset-bottom));
  inset-inline-end: max(16px, env(safe-area-inset-right));
  z-index: 2147483000;
  inline-size: min(440px, calc(100vw - 32px));
  box-sizing: border-box;
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 7px;
  background: var(--vx-craft-case, #1d1c1b);
  color: var(--vx-craft-ink, #f4f6fa);
  font: 600 11px/1 'JetBrains Mono', ui-monospace, monospace;
  letter-spacing: 0.06em;
  box-shadow: inset 0 1px 0 var(--vx-craft-bevel, #ffffff24), inset 0 -2px 0 #0007, 0 0 0 1px #0009, 0 8px 22px #000a;
}
.vx-shell-strip[data-esc-translucent] { background: color-mix(in srgb, var(--vx-craft-case, #1d1c1b) 78%, transparent); backdrop-filter: blur(10px); }
.vx-shell-route { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 8px; }
.vx-shell-strip .vx-oled {
  padding: 6px 9px;
  border-radius: 4px;
  background: #0b0b0c;
  box-shadow: inset 0 2px 4px #000d, 0 1px 0 var(--vx-craft-bevel, #ffffff1c);
  white-space: nowrap;
}
.vx-shell-from, .vx-shell-to { color: #ffb347; text-shadow: 0 0 6px #ff8a1f66; }
.vx-shell-chevrons {
  display: flex; justify-content: center; gap: 2px; min-inline-size: 0; overflow: hidden;
  padding: 6px; border-radius: 4px; background: #0b0b0c; box-shadow: inset 0 2px 4px #000d;
}
.vx-shell-chevrons > i {
  inline-size: 7px; block-size: 10px; flex: none;
  clip-path: polygon(0 0, 45% 0, 100% 50%, 45% 100%, 0 100%, 55% 50%);
  background: #3a1a10;
  animation: vx-shell-chevron 1.1s linear infinite;
}
.vx-shell-strip[data-returning] .vx-shell-chevrons { transform: scaleX(-1); }
${Array.from({ length: STRIP_CHEVRONS }, (_, i) => `.vx-shell-chevrons > i:nth-child(${i + 1}) { animation-delay: ${(i * 0.09).toFixed(2)}s; }`).join('\n')}
@keyframes vx-shell-chevron { 0%, 40% { background: #ff5a1f; box-shadow: 0 0 6px #ff5a1f; } 70%, 100% { background: #3a1a10; box-shadow: none; } }
.vx-shell-meter { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 8px; }
.vx-shell-bar {
  display: grid; grid-template-columns: repeat(${STRIP_SEGMENTS}, 1fr); gap: 2px;
  block-size: 22px; padding: 4px; border-radius: 4px;
  background: #0b0b0c; box-shadow: inset 0 2px 5px #000e, 0 1px 0 var(--vx-craft-bevel, #ffffff1c);
}
.vx-shell-bar > i { border-radius: 1px; background: #241612; box-shadow: inset 0 1px 0 #ffffff0a; }
${Array.from({ length: STRIP_SEGMENTS }, (_, i) => {
  const t = i / (STRIP_SEGMENTS - 1)
  const r = 255, g = Math.round(64 + t * 120), b = Math.round(24 + t * 20)
  return `.vx-shell-bar > i:nth-child(${i + 1})[data-on] { background: rgb(${r} ${g} ${b}); box-shadow: 0 0 5px rgb(${r} ${g} ${b} / 0.7); }`
}).join('\n')}
.vx-shell-pct { min-inline-size: 4.2ch; text-align: end; font-size: 17px; color: #ffb347; text-shadow: 0 0 8px #ff8a1f88; }
.vx-shell-cancel {
  position: relative; display: inline-flex; align-items: center;
  min-block-size: 34px; padding: 8px 12px 6px 24px; border: 0; border-radius: 5px;
  background: var(--vx-craft-cap, linear-gradient(180deg, #2a2f3a, #191d24));
  color: var(--vx-craft-cap-ink, #f4f6fa);
  font: 600 12px/1 'Space Grotesk', system-ui, sans-serif; letter-spacing: 0.02em; cursor: pointer;
  box-shadow: inset 0 1px #ffffff2e, inset 0 -2px #0006, 0 3px 0 var(--vx-craft-skirt, #101014), 0 4px 6px #0008;
}
.vx-shell-cancel:active:not(:disabled) { transform: translateY(2px); box-shadow: inset 0 1px #ffffff2e, inset 0 -1px #0006, 0 1px 0 var(--vx-craft-skirt, #101014); }
.vx-shell-cancel:disabled { opacity: 0.45; cursor: default; }
.vx-shell-cancel:focus-visible { outline: 2px solid #f4f7fa; outline-offset: 2px; }
.vx-shell-legend {
  position: absolute; inset-block-start: 4px; inset-inline-start: 6px;
  font: 600 7.5px/1 'JetBrains Mono', ui-monospace, monospace; letter-spacing: 0.04em;
  color: color-mix(in srgb, var(--vx-craft-cap-ink, #f4f6fa) 65%, transparent);
  background: none; border: 0; box-shadow: none; padding: 0;
}
.vx-shell-telemetry {
  display: grid; grid-template-columns: auto 1fr; gap: 3px 10px; margin: 0; padding: 6px 8px;
  border-radius: 4px; background: #0b0b0c; box-shadow: inset 0 2px 4px #000d; font-size: 9.5px;
}
.vx-shell-telemetry dt { color: #8f96a3; }
.vx-shell-telemetry dd { margin: 0; color: #5ef0a0; }
@media (pointer: coarse) {
  .vx-shell-legend { display: none; }
  .vx-shell-cancel { padding-inline-start: 12px; min-block-size: 36px; }
  .vx-shell-cancel::before { content: ''; position: absolute; inset: -6px; }
}
@media (max-width: 520px) {
  .vx-shell-strip { inline-size: calc(100vw - 32px); }
  .vx-shell-route { grid-template-columns: 1fr auto 1fr; }
  .vx-shell-from, .vx-shell-to { overflow: hidden; text-overflow: ellipsis; }
}
@media (prefers-reduced-motion: reduce) {
  .vx-shell-chevrons > i { animation: none; background: #ff5a1f; }
}
`

/** The parts of the page the strip uses. */
export interface StripDoc {
  createElement(tag: string): StripElement
  readonly head: { append(el: unknown): void } | null
  readonly body: { append(el: unknown): void } | null
  readonly activeElement?: unknown
}
export interface StripElement extends ListenTarget {
  className: string
  innerHTML: string
  textContent: string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  toggleAttribute(name: string, force?: boolean): boolean
  getAttribute(name: string): string | null
  closest(selector: string): unknown
  querySelector(selector: string): { focus?(): void } | null
  remove(): void
  readonly style: { setProperty(name: string, value: string): void }
}

export interface TransitionStrip {
  /** Draws `status`; call it from the shell's `onStatus`. */
  update(status: ShellStatus): void
  /** The strip's root while it is shown. */
  element(): StripElement | null
  dispose(): void
}

const TRANSLUCENT = ['smoke-poly', 'jade-poly', 'purple-poly']

/**
 * The strip on a page: shown while a transition runs, gone when it ends. Esc and the Cancel key call `cancel` while
 * it is shown; Esc is caught before the page's own handlers (capture phase), so it never also opens Settings.
 */
export function createTransitionStrip(o: {
  doc: StripDoc
  win: ListenTarget
  cancel: () => boolean
  telemetry: () => boolean
  touch: () => boolean
  storage?: Storage | null
}): TransitionStrip {
  let el: StripElement | null = null
  let last = ''
  let styled = false
  const onClick = (e: { target?: { closest?(s: string): unknown } | null }) => {
    if (e.target?.closest?.('.vx-shell-cancel')) o.cancel()
  }
  const onKey = (e: { key?: string; code?: string; repeat?: boolean; preventDefault(): void; stopImmediatePropagation(): void }) => {
    if (!el || (e.key !== 'Escape' && e.code !== 'Escape')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (!e.repeat) o.cancel()
  }
  const show = () => {
    if (el) return el
    if (!styled && o.doc.head) {
      const style = o.doc.createElement('style')
      style.textContent = SHELL_STRIP_CSS
      style.setAttribute('data-vx-shell-css', '')
      o.doc.head.append(style)
      styled = true
    }
    const root = o.doc.createElement('aside')
    root.className = 'vx-shell-strip'
    root.setAttribute('data-vx-surface', 'hardware')
    root.setAttribute('role', 'status')
    root.setAttribute('aria-live', 'polite')
    let build: { enclosure?: unknown } | null = null
    try { build = applyHardwareBuild(root, loadHardwareBuild(o.storage ?? undefined)) } catch { build = null }
    root.toggleAttribute('data-esc-translucent', TRANSLUCENT.includes(String(build?.enclosure ?? '')))
    root.addEventListener('click', onClick as (e: never) => void)
    o.win.addEventListener('keydown', onKey as (e: never) => void, true)
    o.doc.body?.append(root)
    el = root
    last = ''
    return root
  }
  const hide = () => {
    if (!el) return
    el.removeEventListener('click', onClick as (e: never) => void)
    o.win.removeEventListener('keydown', onKey as (e: never) => void, true)
    el.remove()
    el = null
    last = ''
  }
  return {
    update(status) {
      const v = stripView(status, { telemetry: o.telemetry(), touch: o.touch() })
      if (!v.visible) { hide(); return }
      const root = show()
      root.setAttribute('aria-label', `${v.returning ? 'Returning to' : 'Going to'} ${v.toLabel}`)
      root.toggleAttribute('data-returning', v.returning)
      const html = stripMarkup(v)
      if (html === last) return
      const cancel = root.querySelector('.vx-shell-cancel')
      const focused = cancel !== null && o.doc.activeElement === cancel
      root.innerHTML = html
      last = html
      if (focused) root.querySelector('.vx-shell-cancel')?.focus?.()
    },
    element: () => el,
    dispose: hide,
  }
}

// ── Switches ──

/** Whether this visit runs the app shell: on by default (#1367); `?appshell=0` or `vw.appShell` = `0` disables it. */
export function appShellAsked(search: string, storage?: Pick<Storage, 'getItem'> | null): boolean {
  const q = new URLSearchParams(search).get('appshell')
  if (q === '0') return false
  if (q === '1' || q === '' || q === 'slow') return true
  try {
    const stored = storage?.getItem('vw.appShell')
    if (stored === '0') return false
    if (stored === '1') return true
  } catch { /* storage blocked */ }
  return true
}

/** Whether each pack is slowed so a person can watch the strip: any `appshell=slow`, as in `?appshell=1&appshell=slow`. */
export function appShellSlow(search: string): boolean {
  return new URLSearchParams(search).getAll('appshell').includes('slow')
}

/** Whether the strip shows the pack telemetry: only the Debug telemetry switch (`?debug=1` on pages that keep it). */
export function shellTelemetryOn(query: Pick<URLSearchParams, 'get'>): boolean {
  return query.get('debug') === '1'
}

// ── The game as a mode ──

/** The parts of the page that putting the game's overlays away uses. */
export interface OverlayDoc {
  querySelector(selector: string): unknown
  querySelectorAll(selector: string): Iterable<unknown>
  readonly activeElement?: unknown
}

export interface GameOverlays {
  doc: OverlayDoc
  /** The world map and the phone, null until the game has loaded them. */
  map(): { readonly open: boolean; toggle(open?: boolean): void } | null
  phone(): { readonly open: boolean; closePhone(): void } | null
}

/**
 * Puts away whatever the game has open over its picture: the world map, the phone, a modal dialog (not the card that
 * says the game failed), a popover and Settings (`#realm-sky`, by its own close key, which also lets go of its input
 * mode). Then it takes the focus off the game's control that had it, so Enter in the Studio does not press it unseen.
 */
export function closeGameOverlays(o: GameOverlays): void {
  const step = (what: string, fn: () => void) => { try { fn() } catch (e) { console.warn(`app-shell: closing ${what} failed`, e) } }
  step('the map', () => { const map = o.map(); if (map?.open) map.toggle(false) })
  step('the phone', () => { const phone = o.phone(); if (phone?.open) phone.closePhone() })
  step('a dialog', () => { for (const d of o.doc.querySelectorAll('dialog:modal:not(.vw-fail)')) (d as { close(): void }).close() })
  step('a popover', () => { for (const p of o.doc.querySelectorAll('[popover]:popover-open')) (p as { hidePopover(): void }).hidePopover() })
  step('Settings', () => { (o.doc.querySelector('#realm-sky:not([hidden]) .esc-close') as { click(): void } | null)?.click() })
  step('the focus', () => { (o.doc.activeElement as { blur?(): void } | null)?.blur?.() })
}

/**
 * The game page as a mode. Leaving it closes its overlays, so coming back lands in play, and stops it running.
 * It holds on to the SF world: this page cannot boot it twice.
 */
export function gamePageMode(o: GameOverlays & { run(running: boolean): void }): AppMode {
  return {
    mount() { o.run(true) },
    unmount() { closeGameOverlays(o); o.run(false) },
    disposeGpuResources() {},
  }
}

// ── A stand-in Studio mode for QA, until the Studio's own modes join the game page (#1371, #1385) ──

export interface StubDoc {
  createElement(tag: string): StripElement
  readonly body: { append(el: unknown): void } | null
}

/**
 * A plain hardware panel for a Studio route: its stamp, a Start (P) key back to San Francisco and a key for each other
 * Studio route. It holds no GPU memory. It exists so the transitions, the strip and the history can be tried on the
 * game page (`?appshell=1`) before the Studio's own modes are built into it.
 */
export function studioStandInMode(o: { doc: StubDoc; win: ListenTarget; mode: ModeId; navigate(path: string): void }): AppMode {
  let el: StripElement | null = null
  const route = routeOf(o.mode)
  const keys = SHELL_ROUTES.filter(r => r.mode !== 'game' && r.mode !== o.mode)
  return {
    mount(scope) {
      const root = o.doc.createElement('section')
      root.className = 'vx-shell-standin'
      root.setAttribute('data-vx-surface', 'hardware')
      root.setAttribute('data-shell-mode', o.mode)
      root.setAttribute('style', 'position:fixed;inset:0;z-index:2147482000;display:grid;place-content:center;gap:12px;background:#121212;color:#f4f6fa;font:600 13px/1.4 system-ui,sans-serif;text-align:center')
      root.innerHTML = `<h1 style="font:700 18px/1 'JetBrains Mono',monospace;letter-spacing:.08em">${esc(route.label)}</h1>
        <p>This part of the Studio opens here once it is built into the game.</p>
        <nav style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center">
          <button class="vx-hw-key" type="button" data-shell-go="/" aria-keyshortcuts="P"><kbd aria-hidden="true">P</kbd> Start</button>
          ${keys.map(r => `<button class="vx-hw-key" type="button" data-shell-go="${r.path}">${esc(r.label)}</button>`).join('')}
        </nav>`
      scope.listen<{ target?: { closest?(s: string): { getAttribute(n: string): string | null } | null } | null }>(root, 'click', (e) => {
        const go = e.target?.closest?.('[data-shell-go]')?.getAttribute('data-shell-go')
        if (go) o.navigate(go)
      })
      scope.listen<{ key?: string; repeat?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }>(o.win, 'keydown', (e) => {
        if ((e.key === 'p' || e.key === 'P') && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) o.navigate('/')
      })
      o.doc.body?.append(root)
      el = root
    },
    unmount() { el?.remove(); el = null },
    disposeGpuResources() {},
  }
}

/**
 * Hands the settings console's Studio key, `S` and build badge (settings-console.ts `setSettingsNavigator`) to the
 * shell, so they switch modes in place instead of loading a page. Only when the shell can mount the Studio Hub:
 * otherwise the console keeps no Studio key (`studioReachable`). Returns the undo.
 */
export function connectSettings(shell: Pick<AppShell, 'has' | 'navigate'>, setNavigator: (fn: ((route: string) => void) | null) => void): () => void {
  if (!shell.has('studio-hub')) return () => {}
  setNavigator((route) => { void shell.navigate(route) })
  return () => setNavigator(null)
}

/**
 * Packs that are already in the page's bundle: nothing to fetch. The SF world cannot be freed and booted again yet
 * (main.ts boots it once), so its packs are parked, not released, and the Debug telemetry says so.
 */
export const bundledLoader: PackLoader = {
  load: async () => {},
  release: (pack) => !PACKS[pack].world,
}

/**
 * Creates a pack loader wired to real SF world / Studio pack hooks. When `releaseWorld` is provided, releasing
 * `sf-world-core` and `sf-city-chunks` actually frees SF world memory and reports `RELEASED` instead of `PARKED`.
 */
export function createPackLoader(o: {
  loadWorldCore?: (ctx: { signal: AbortSignal; progress(f: number): void }) => Promise<void>
  loadWorldChunks?: (ctx: { signal: AbortSignal; progress(f: number): void }) => Promise<void>
  releaseWorldCore?: () => boolean
  releaseWorldChunks?: () => boolean
  loadPack?: (pack: PackId, ctx: { signal: AbortSignal; progress(f: number): void }) => Promise<void>
  releasePack?: (pack: PackId) => boolean
}): PackLoader {
  return {
    async load(pack, ctx) {
      if (pack === 'sf-world-core' && o.loadWorldCore) { await o.loadWorldCore(ctx); return }
      if (pack === 'sf-city-chunks' && o.loadWorldChunks) { await o.loadWorldChunks(ctx); return }
      if (o.loadPack) { await o.loadPack(pack, ctx); return }
      ctx.progress(1)
    },
    release(pack) {
      if (pack === 'sf-world-core' && o.releaseWorldCore) return o.releaseWorldCore()
      if (pack === 'sf-city-chunks' && o.releaseWorldChunks) return o.releaseWorldChunks()
      if (o.releasePack) return o.releasePack(pack)
      return !PACKS[pack].world
    },
  }
}

/**
 * The bundled loader, slowed for a person to watch (`?appshell=slow`): each pack takes `ms`, reporting progress in
 * steps, and stops on Cancel. Optionally wraps a real `inner` PackLoader so real release/load still runs.
 */
export function slowLoader(ms = 1500, steps = 10, inner: PackLoader = bundledLoader): PackLoader {
  return {
    load: async (pack, { signal, progress }) => {
      await inner.load(pack, { signal, progress: () => {} })
      await new Promise<void>((resolve, reject) => {
        let step = 0
        const timer = setInterval(() => {
          if (signal.aborted) { clearInterval(timer); reject(new Cancelled()); return }
          progress(++step / steps)
          if (step >= steps) { clearInterval(timer); resolve() }
        }, ms / steps)
      })
    },
    release: (pack) => inner.release(pack),
  }
}

/**
 * Runs the shell on the game page: the game mode, live Studio modes (or stand-ins for tests), the transition strip,
 * and the settings console's Studio key. Supports both warm Game adoption (`/` / `/city`) and cold Studio boot
 * (`/studio`, `/studio/podium`, `/studio/audio`, `/studio/finish`, `/studio/ui-kit`) without booting SF world.
 * While the game is away `keys` is shut, so no key reaches it; the strip and Studio modes hear keys through the gate.
 */
export function installAppShell(o: {
  game: AppMode | ModeFactory
  /** Made before any of the game's own key listeners (key-gate.ts). */
  keys: KeyGate
  win: Window
  doc: Document
  telemetry: boolean
  /** Slow each pack down so a person can watch the strip (`?appshell=slow`). */
  slow?: boolean
  /** Custom pack loader (defaults to `bundledLoader`; wrapped by `slowLoader` when `slow` is true). */
  loader?: PackLoader
  /** Live Studio mode factories (any omitted Studio mode falls back to `studioStandInMode`). */
  modes?: Partial<Record<Exclude<ModeId, 'game'>, (shell: AppShell) => AppMode | Promise<AppMode>>>
  /** Optional status listener (e.g. for map-zoom / diagonal-split transition overlays). */
  onStatus?: (status: ShellStatus) => void
  /** Explicit cold Studio boot override; defaults to true when the current URL is a Studio route. */
  coldStudio?: boolean
  /** Path the game uses when navigating back to `'game'` (defaults to `/` when on a Studio route, else current path). */
  gamePath?: string
  setNavigator: (fn: ((route: string) => void) | null) => void
}): AppShell {
  const win = o.win as unknown as ListenTarget
  let storage: Storage | null = null
  try { storage = o.win.localStorage } catch { storage = null }
  const coarse = typeof o.win.matchMedia === 'function' ? o.win.matchMedia('(pointer: coarse)') : null
  const baseLoader = o.loader ?? bundledLoader
  const initialRoute = routeForPath(o.win.location.pathname)
  const coldStudio = o.coldStudio ?? Boolean(initialRoute && initialRoute.mode !== 'game')
  let strip: TransitionStrip | null = null
  const shell = createAppShell({
    history: o.win.history,
    location: o.win.location,
    events: win,
    loader: o.slow ? slowLoader(1500, 10, baseLoader) : baseLoader,
    gamePath: o.gamePath ?? (initialRoute ? '/' : o.win.location.pathname),
    raf: (fn) => o.win.requestAnimationFrame(fn),
    caf: (id) => o.win.cancelAnimationFrame(id),
    onStatus: (s) => {
      strip?.update(s)
      o.onStatus?.(s)
    },
  })
  strip = createTransitionStrip({
    doc: o.doc as unknown as StripDoc, win: o.keys, storage,
    cancel: () => shell.cancel(), telemetry: () => o.telemetry, touch: () => coarse?.matches ?? false,
  })
  const gameFactory = typeof o.game === 'function' ? o.game : () => o.game as AppMode
  shell.register('game', async () => {
    const inner = await gameFactory()
    return {
      mount: (scope) => { o.keys.setShut(false); return inner.mount(scope) },
      unmount: () => { o.keys.setShut(true); inner.unmount() },
      disposeGpuResources: () => inner.disposeGpuResources(),
    }
  })
  for (const r of SHELL_ROUTES) {
    if (r.mode === 'game') continue
    const custom = o.modes?.[r.mode]
    shell.register(r.mode, custom
      ? () => custom(shell)
      : () => studioStandInMode({ doc: o.doc as unknown as StubDoc, win: o.keys, mode: r.mode, navigate: (p) => { void shell.navigate(p) } }))
  }
  if (coldStudio) {
    o.keys.setShut(true)
    void shell.start()
  } else {
    void shell.adopt('game')
  }
  connectSettings(shell, o.setNavigator)
  return shell
}
