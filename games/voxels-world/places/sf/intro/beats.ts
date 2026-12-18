// What happens in the opening, as it happens. The chase (features/intro.ts) tells it once, here; the camera, the
// sound and the set pieces listen, so none of them reads the chase's own state or edits its file.
//
// A beat is the chase's own event record: `t` seconds of the world's clock since the opening began, `kind` what
// happened ('begun', 'barricade', 'downtown', 'cutoff', 'boost', 'hide', 'lost', 'clear', 'wreck', 'boxed', 'retry',
// 'delivered', ...), `s` metres along the route, `note` any detail. A listener that throws is reported and skipped:
// it must never stop the chase.
export interface Beat { t: number; kind: string; s: number; note?: string }

type Heard = (beat: Beat) => void
const heard = new Set<Heard>()

export const introBeats = {
  /** Hears every beat from now on. Returns the way to stop hearing. */
  on(fn: Heard): () => void {
    heard.add(fn)
    return () => { heard.delete(fn) }
  },
  emit(beat: Beat): void {
    for (const fn of heard) {
      try { fn(beat) } catch (e) { console.error('intro beat listener', beat.kind, e) }
    }
  },
}
