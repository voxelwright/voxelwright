// Work that belongs to a second and not to a frame takes turns (#2590).
//
// The bounce light's volumes and the fog's volume are carried from frame to frame: how often they are brought up to date
// is a matter of how fast light and fog move, not of how often the picture is drawn. Drawn at 82 or 165 frames a second they
// cost as much a frame as at 55 and took what the shorter frame had. Each is brought up to date at least `EVERY_MS` apart, and
// where there is a choice not in the same frame as the other, so that no frame pays for both. At 72 frames a second and
// under that is every frame, as before.
// Import-free. Strictly erasable TypeScript (Node strips the types).

/** The least time between two refreshes of one volume, ms: a frame of 60 or 72 a second always has its turn. */
export const EVERY_MS = 13

export interface FrameTurns {
  /** Whether this frame brings the bounce light's volumes up to date, and whether the fog's. */
  readonly light: boolean
  readonly fog: boolean
  /** A drawn frame `dtMs` long begins. */
  next(dtMs: number): void
}

export function createFrameTurns(): FrameTurns {
  let light = true, fog = true, sinceLight = 0, sinceFog = 0
  return {
    get light() { return light },
    get fog() { return fog },
    next(dtMs: number) {
      const dt = dtMs > 0 && Number.isFinite(dtMs) ? dtMs : EVERY_MS
      sinceLight += dt; sinceFog += dt
      light = sinceLight >= EVERY_MS
      // (Its turn has come and the light's too: the next frame, unless that is long after.)
      fog = dt >= EVERY_MS || (sinceFog >= EVERY_MS && !(light && sinceFog < 2 * EVERY_MS))
      if (light) sinceLight = 0
      if (fog) sinceFog = 0
    },
  }
}

/** The page's own: the frame loop says when a drawn frame begins, the scene and the fog ask. */
export const frameTurns: FrameTurns = createFrameTurns()
