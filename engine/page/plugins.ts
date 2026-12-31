// The page side of the engine's plugins (#264, the WORKSHOP lane; ../plugins.ts says what a plugin is). The world
// says which plugins have something for a page; each is a module this page imports when it is told of it, while
// it runs: nothing is loaded again. A plugin's module is the engine's own code, served from the checkout the server
// runs from, at an address that changes with its text (`?v=`), so a changed one is new to the browser.
//
//   export default (page) => ({ state(v) {}, once(v) {}, close() {} })
//
// `page.engine` is what the page's own modules share (`globalThis.engine`: the hud, the sound, the picture, and
// `engine.draws`, below, to draw with);
// `state` is given what the plugin's world side last said is so (and again to a page that joins later, and to a
// new version of the module), or null when that is so no longer (the page stepped to another realm); `once` is given something that happens now; `close` is called when the module is
// replaced or the plugin is gone, and must take away whatever it put on the page.
import type { Link, Plugged } from './link.ts'
import type { Target } from '../probe/gpu.ts'
import type { View } from './march.ts'

export interface PagePlugin { state?(v: unknown): void; once?(v: unknown): void; close?(): void }
export interface Plugins {
  /** The page sides that are in, by name: the version of each. */
  readonly loaded: Record<string, string>
  /** How long each import took, ms, by name: the last one. */
  readonly took: Record<string, number>
  /** What went wrong bringing one in, by name. */
  readonly errors: Record<string, string>
  /** What a plugin's module answered with, if it is in: for the checks. */
  of(name: string): PagePlugin | null
}

/**
 * A page plugin registers a named pass with `engine.draws` (#264) and removes it on `close`.
 * The ordinary callback draws after the world and smoke, before the wand's marker. A plugin can also
 * supply geometry for the world phase. Both callbacks share the same lifetime and failure handling.
 */
export type Pass = (encoder: GPUCommandEncoder, to: Target, view: View, time: number) => void
export interface Passes {
  /** Optional depth-writing geometry can run before effects, leaving the ordinary draw late. */
  add(name: string, draw: Pass, options?: { world: Pass }): void
  remove(name: string): void
  /** Call once per frame, or split into world then late. Without a phase both run together in registration order. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, time: number, phase?: 'world' | 'late'): void
  readonly names: string[]
}
export function passes(): Passes {
  const all = new Map<string, { draw: Pass; world?: Pass }>()
  return {
    add(name, draw, options) { all.set(name, { draw, world: options?.world }) },
    remove(name) { all.delete(name) },
    draw(encoder, to, view, time, phase) {
      for (const [name, { draw, world }] of all) try {
        if (phase !== 'late') world?.(encoder, to, view, time)
        if (phase !== 'world') draw(encoder, to, view, time)
      } catch (e) { all.delete(name); console.warn(`the pass "${name}" failed and was taken out: ${e}`) }
    },
    get names() { return [...all.keys()] },
  }
}

type WorkerBuilds = { sectors: string; shadow: string }
export function plugins(far: Link, recore: (url: string, onRetry: () => void, signal: AbortSignal) => Promise<number>,
  workers?: { changes: EventTarget; read: () => WorkerBuilds }): Plugins {
  /** By name: the version wanted, the module's answer once it is in, and what it was last told is so. */
  const all = new Map<string, { v: string; api: PagePlugin | null; state?: unknown; coming: Promise<void> }>()
  const took: Record<string, number> = {}, errors: Record<string, string> = {}
  const close = (name: string) => { const p = all.get(name); try { p?.api?.close?.() } catch (e) { console.warn(`plugin ${name}: ${e}`) } if (p) p.api = null }
  const bring = (name: string, v: string) => {
    const p = all.get(name) ?? { v: '', api: null, coming: Promise.resolve() }
    all.set(name, p)
    if (p.v === v) return
    p.v = v
    // One after another for a name: a version that is slow to come is not put in over a later one.
    p.coming = p.coming.then(async () => {
      if (p.v !== v) return
      const began = performance.now()
      try {
        const made = (await import(`/plugins/${name}/page.ts?v=${v}`)).default as (page: { engine: unknown; link: Link }) => PagePlugin
        if (p.v !== v) return
        close(name)
        p.api = made({ engine: (globalThis as unknown as { engine: unknown }).engine, link: far }) ?? {}
        if (p.state !== undefined) p.api.state?.(p.state)
        took[name] = performance.now() - began
        delete errors[name]
      } catch (e) { errors[name] = String(e); console.warn(`plugin ${name} did not load: ${e}`) }
    })
  }
  let pending: AbortController | undefined
  far.onplugged = (m: Plugged) => {
    // A join or a live update announces the build running in this realm.
    if ('core' in m) {
      if (!/^[0-9a-f]+$/.test(m.core) || far.streamSignal.aborted) return
      pending?.abort()
      pending = new AbortController()
      const signal = AbortSignal.any([far.streamSignal, pending.signal])
      const clear = () => {
        delete took['the core']
        delete errors['the core']
      }
      clear()
      signal.addEventListener('abort', clear, { once: true })
      const base = far.base
      let reporting: AbortController | undefined
      let sequence = 0
      const report = async (state: 'retrying' | 'applied' | 'failed', builds?: WorkerBuilds) => {
        if (!m.receipt || signal.aborted) return
        reporting?.abort()
        reporting = new AbortController()
        const stop = AbortSignal.any([signal, reporting.signal])
        // Retry delivery of this result only while its stream and receipt
        // still own it. A lost response never triggers another installation.
        const body = JSON.stringify({ receipt: m.receipt, state, ...(builds && { ...builds, sequence: ++sequence }) })
        for (let delay = 500; !stop.aborted; delay = Math.min(15_000, delay * 2)) {
          try {
            const res = await far.fetch(`${base}/core`, { method: 'POST', body,
              signal: AbortSignal.any([stop, AbortSignal.timeout(10_000)]) })
            if (res.ok || (res.status < 500 && res.status !== 408 && res.status !== 429)) return
          } catch { /* Try again while this stream still wants the same result. */ }
          if (stop.aborted) return
          await new Promise<void>(resolve => {
            const timer = setTimeout(finish, delay)
            function finish() { clearTimeout(timer); stop.removeEventListener('abort', finish); resolve() }
            stop.addEventListener('abort', finish, { once: true })
          })
        }
      }
      void recore(`/page/core.wasm?v=${m.core}`, () => {
        if (signal.aborted) return
        errors['the core'] = 'Waiting for nearby tiles'
        void report('retrying')
      }, signal).then(ms => {
        if (signal.aborted) return
        delete errors['the core']
        took['the core'] = ms
        if (!workers || !m.receipt) return void report('applied')
        // Keep the terminal installation receipt. Subsequent reports describe
        // the workers independently, including a later recovery on stock.
        let last = workers.read()
        void report('applied', last).then(() => {
          if (signal.aborted) return
          const refresh = () => {
            const next = workers.read()
            if (next.sectors === last.sectors && next.shadow === last.shadow) return
            last = next
            void report('applied', next)
          }
          workers.changes.addEventListener('change', refresh, { signal })
          refresh()
        })
      }, err => {
        if (signal.aborted) return
        errors['the core'] = String(err)
        void report('failed')
      })
      return
    }
    if ('list' in m) {
      for (const name of [...all.keys()]) if (!m.list.some((p) => p.name === name)) { close(name); all.delete(name) }
      for (const p of m.list) if (/^[a-z0-9-]+$/.test(p.name) && /^[0-9a-f]+$/.test(p.v)) bring(p.name, p.v)
      return
    }
    const p = all.get(m.plugin)
    // Gone from this world, or this world left for another: what it showed is so no longer.
    if ('gone' in m) { if (p && p.state !== undefined) { p.state = undefined; try { p.api?.state?.(null) } catch (e) { console.warn(`plugin ${m.plugin}: ${e}`) } } return }
    try {
      if ('state' in m) { if (p) { p.state = m.state; p.api?.state?.(m.state) } else all.set(m.plugin, { v: '', api: null, state: m.state, coming: Promise.resolve() }) }
      else p?.api?.once?.(m.once)
    } catch (e) { console.warn(`plugin ${m.plugin}: ${e}`) }
  }
  return { get loaded() { return Object.fromEntries([...all].filter(([, p]) => p.api).map(([name, p]) => [name, p.v])) }, took, errors, of: (name) => all.get(name)?.api ?? null }
}
