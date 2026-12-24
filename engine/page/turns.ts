// Work that belongs to a second and not to a frame takes turns (#2590).
//
// The bounce light's volumes and the fog's volume are carried from frame to frame: how often they are brought up to date
// is a matter of how fast light and fog move, not of how often the picture is drawn. Drawn at 82 or 165 frames a second they
// cost as much a frame as at 55 and took what the shorter frame had. Each is brought up to date at least `EVERY_MS` apart, and
// where there is a choice not in the same frame as the other, so that no frame pays for both. The street's traffic and its
// walkers take turns the same way (kits/open-world/street/between-steps.ts). At 72 frames a second and
// under that is every frame, as before. The fog's volume lies along the view, so a frame that turns the view makes it anew too.
// Import-free. Strictly erasable TypeScript (Node strips the types).

/** The least time between two refreshes of one volume, ms: a frame of 60 or 72 a second always has its turn. */
export const EVERY_MS = 13

export interface Turns {
  /** Whether it is the first one's turn in this frame, and whether the second's. */
  readonly first: boolean
  readonly second: boolean
  /** A frame `dtMs` long begins. */
  next(dtMs: number): void
}

/** For two pieces of work: over 72 frames a second no frame does both. */
export function createTurns(): Turns {
  let first = true, second = true, sinceFirst = 0, sinceSecond = 0
  return {
    get first() { return first },
    get second() { return second },
    next(dtMs: number) {
      const dt = dtMs > 0 && Number.isFinite(dtMs) ? dtMs : EVERY_MS
      sinceFirst += dt; sinceSecond += dt
      first = sinceFirst >= EVERY_MS
      // (Its turn has come and the first one's too: the next frame, unless that is long after.)
      second = dt >= EVERY_MS || (sinceSecond >= EVERY_MS && !(first && sinceSecond < 2 * EVERY_MS))
      if (first) sinceFirst = 0
      if (second) sinceSecond = 0
    },
  }
}

const drawn = createTurns()
/** The page's own: the frame loop says when a drawn frame begins, and the scene and the fog ask whether they bring their volumes up to date. */
export const frameTurns = {
  /** Whether this frame brings the bounce light's volumes up to date, and whether the fog's. */
  get light(): boolean { return drawn.first },
  get fog(): boolean { return drawn.second },
  next: drawn.next,
}

/** A view as the page draws it: where the eye is (cells), its own axes and how wide it looks. */
export interface TurnedView {
  readonly eye: ArrayLike<number>
  readonly forward: ArrayLike<number>
  readonly right: ArrayLike<number>
  readonly tanHalf: number
}
/** Moved further than this between two frames (cells) the eye has been put somewhere else, and has not gone there. */
const PUT = 10
/** And moved this far to a side, what is near stands in other cells: 16 m/s across the view at 82 frames a second. */
const ASIDE = 2
export interface HeldView {
  /** The volume is made for this view. */
  keep(view: TurnedView): void
  /** Whether it may still be shown over this one: turned by less than half of one of its cells. */
  holds(view: TurnedView, aspect: number, cells: readonly number[]): boolean
}
/** For a volume of `cells` across and down that lies along the view, as the fog's does. */
export function createHeldView(): HeldView {
  const eye = new Float64Array(3), forward = new Float64Array(3), right = new Float64Array(3)
  let tanHalf = 0
  const off = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
  return {
    keep(view) {
      for (let i = 0; i < 3; i++) { eye[i] = view.eye[i]; forward[i] = view.forward[i]; right[i] = view.right[i] }
      tanHalf = view.tanHalf
    },
    holds(view, aspect, cells) {
      const half = tanHalf * Math.min(aspect / cells[0], 1 / cells[1])
      const x = view.eye[0] - eye[0], y = view.eye[1] - eye[1], z = view.eye[2] - eye[2]
      const moved = Math.hypot(x, y, z), on = x * forward[0] + y * forward[1] + z * forward[2]
      return tanHalf > 0 && Math.abs(view.tanHalf - tanHalf) < half && off(view.forward, forward) < half && off(view.right, right) < half
        && moved < PUT && moved * moved - on * on < ASIDE * ASIDE
    },
  }
}
