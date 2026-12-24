// A page that is left is let go of (#2590).
//
// A browser keeps the pages one leaves as they are, for the Back button, for some minutes. A game left by a link and opened again
// was kept each time with its world and its graphics memory: 2 to 4 GB, and as much on the card, for every visit in one tab. The
// third or fourth took the tab down. A page that holds a lock is not kept (Chromium, Firefox). Where one is kept all the same it
// gives the card back as it goes, and is loaded anew when somebody comes back to it.
// Import-free. Strictly erasable TypeScript (Node strips the types).

export interface LeftPage {
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener'>
  readonly locks?: Pick<LockManager, 'request'> | undefined
  /** Gives back what a kept page has no use for. */
  letGo(): void
  reload(): void
}

/** Returns what undoes it. */
export function goneWhenLeft(o: LeftPage): () => void {
  let release: (() => void) | null = null
  // (A name of its own: a second tab would wait for the same one, and a page that waits holds nothing.)
  const name = `voxelwright.here.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`
  try { o.locks?.request(name, () => new Promise<void>((done) => { release = done })).catch(() => {}) } catch { /* Locks are not to be had here: the rest stands. */ }
  const hide = (e: Event): void => { if ((e as PageTransitionEvent).persisted) o.letGo() }
  const show = (e: Event): void => { if ((e as PageTransitionEvent).persisted) o.reload() }
  o.window.addEventListener('pagehide', hide)
  o.window.addEventListener('pageshow', show)
  return () => {
    release?.()
    o.window.removeEventListener('pagehide', hide)
    o.window.removeEventListener('pageshow', show)
  }
}
