// The game page's key gate (#1367). The game hears keys on `window`, much of it in the capture phase, so a listener
// added later cannot keep a key from it. This one is added before any of them (main.ts, ahead of `input()`).
//
//   - The listeners added to the gate itself (the app shell's strip and the Studio's modes) hear every `keydown`
//     first, whether the gate is shut or not.
//   - While it is shut (the app shell has the game away), the `keydown` then stops there: Settings, the world map
//     and the game's other shortcuts never hear it.
//   - What a key does by itself (typing, Tab, Enter on the control in focus, reload) is untouched, and `keyup`
//     passes, so no key stays held.
//
// No imports and nothing at import time. Strictly erasable TypeScript, so `node test/app-shell.mjs` drives it.

type Listener = (e: never) => void
type Options = boolean | { capture?: boolean }

interface Target {
  addEventListener(type: string, fn: Listener, opts?: Options): void
  removeEventListener(type: string, fn: Listener, opts?: Options): void
}

export interface KeyGate extends Target {
  /** Shut: no `keydown` reaches the page's own listeners. */
  setShut(shut: boolean): void
}

export function createKeyGate(page: EventTarget): KeyGate {
  const win = page as unknown as Target
  const own: { fn: Listener; capture: boolean }[] = []
  let shut = false
  const captures = (o?: Options) => (typeof o === 'object' ? !!o.capture : !!o)
  const find = (fn: Listener, capture: boolean) => own.findIndex(l => l.fn === fn && l.capture === capture)
  const onKey = (e: { cancelBubble?: boolean; stopImmediatePropagation(): void }) => {
    const wasShut = shut
    for (const l of [...own.filter(l => l.capture), ...own.filter(l => !l.capture)]) {
      if (e.cancelBubble) break
      try { l.fn(e as never) } catch (err) { console.warn('key-gate: a listener failed', err) }
    }
    if (wasShut) e.stopImmediatePropagation()
  }
  win.addEventListener('keydown', onKey as Listener, true)
  return {
    addEventListener(type, fn, opts) {
      if (type !== 'keydown') { win.addEventListener(type, fn, opts); return }
      const capture = captures(opts)
      if (find(fn, capture) < 0) own.push({ fn, capture })
    },
    removeEventListener(type, fn, opts) {
      if (type !== 'keydown') { win.removeEventListener(type, fn, opts); return }
      const i = find(fn, captures(opts))
      if (i >= 0) own.splice(i, 1)
    },
    setShut(on) { shut = on },
  }
}
