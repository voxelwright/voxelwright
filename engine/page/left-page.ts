// A page that is left is let go of (#2590).
//
// A browser keeps the pages one leaves as they are, for the Back button, for some minutes. A game left by a link and opened again
// was kept each time with its world and its graphics memory: 2 to 4 GB, and as much on the card, for every visit in one tab. The
// third or fourth took the tab down. A page that holds a lock is not kept (Chromium, Firefox). Where one is kept all the same it
// gives the card back as it goes, and is loaded anew when somebody comes back to it.
// A page that is not kept is still there until the browser cleans up, and the next one is loaded into the same process meanwhile.
// Chrome gives that 16 GB on a machine with 32, and one game takes 5 to 6. So the workers, with two thirds of it, are ended at once.
// Import-free. Strictly erasable TypeScript (Node strips the types).

/** Remembers the workers a page starts from now on, to end them together. */
export function workersOf(scope: { Worker?: typeof Worker }): { endAll(): void; undo(): void } {
  const Own = scope.Worker
  if (!Own) return { endAll() {}, undo() {} }
  const running = new Set<Worker>()
  class Remembered extends Own {
    constructor(url: string | URL, options?: WorkerOptions) { super(url, options); running.add(this) }
    override terminate(): void { running.delete(this); super.terminate() }
  }
  scope.Worker = Remembered
  return { endAll() { for (const w of [...running]) w.terminate() }, undo() { if (scope.Worker === Remembered) scope.Worker = Own } }
}

export interface LeftPage {
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener'>
  readonly locks?: Pick<LockManager, 'request'> | undefined
  /** Where the page's workers are made: those it makes from now on are ended as it is left. */
  readonly scope: { Worker?: typeof Worker }
  /** Gives back what a page that is left has no use for. */
  letGo(): void
  reload(): void
}

/** Returns what undoes it. */
export function goneWhenLeft(o: LeftPage): () => void {
  let release: (() => void) | null = null
  // (A name of its own: a second tab would wait for the same one, and a page that waits holds nothing.)
  const name = `voxelwright.here.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`
  try { o.locks?.request(name, () => new Promise<void>((done) => { release = done })).catch(() => {}) } catch { /* Locks are not to be had here: the rest stands. */ }
  const workers = workersOf(o.scope)
  const hide = (): void => { workers.endAll(); o.letGo() }
  const show = (e: Event): void => { if ((e as PageTransitionEvent).persisted) o.reload() }
  o.window.addEventListener('pagehide', hide)
  o.window.addEventListener('pageshow', show)
  return () => {
    release?.()
    workers.undo()
    o.window.removeEventListener('pagehide', hide)
    o.window.removeEventListener('pageshow', show)
  }
}
