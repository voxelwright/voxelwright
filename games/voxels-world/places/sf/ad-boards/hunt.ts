// The hunt for the city's AI billboards (#2450): puts each board in the world as the player comes near it, looks at
// what is left of it whenever the world changes there, and counts it once when it is down. No page and no picture in
// here, so node plays it on the real core (test/ad-boards.mjs). The page's half is features/ad-boards.ts.
//
// States of a board: not laid -> laid -> down -> not laid, once the player is far off (the city has put it up again by
// the time they are back; far edits are let go of anyway, world-edits.ts `pruneEditsOp`). `reset` (the world is made
// whole again) takes every one back to not laid. A board counted before is laid as any other, vacant, and coming down
// again it counts nothing. Going down, what is left of it loses its posts and falls: a board is down or it is not.
import type { Edit } from '../../../../../engine/page/edits.ts'
import { boardEdit, columnGone, isDown, postsOf, shapeOf, standing, type BoardRecord, type BoardShape } from './board.ts'

/** Boards are laid this far off (cells): past the 500 m the city is drawn in cells, so none is seen to appear. */
export const LAY_WITHIN = 7000
/** Past this a board that is down, or that the world let go of, is not laid any more. */
export const FORGET_PAST = 8000
/** Seconds between looks for boards to lay, and how many a look lays: a car at 90 m/s passes 700 m of them in 8 s. */
const LAY_EVERY = 0.25, LAY_MOST = 2
/** Seconds between looks at what stands, while the world changes there. */
const LOOK_EVERY = 0.1

export interface Standing {
  readonly b: BoardRecord
  readonly shape: BoardShape
  /** The edit it was laid as (0: not laid), and whether the world has it. */
  seq: number
  stood: boolean
  /** The tiles of its panel that stand (board.ts `standing`), as last looked at. */
  mask: number
  down: boolean
  /** It was counted before it was laid, so nobody has booked it. */
  vacant: boolean
}

export interface HuntNeeds {
  lay(edit: Edit): number
  retained(seq: number): boolean
  kind(x: number, y: number, z: number): number
  /** How many edits the world holds, and those after one. */
  done(): number
  editsSince(from: number): readonly { box: readonly number[] }[]
  /** Whether a board is counted already; `count` counts it. */
  counted(id: string): boolean
  count(at: Standing): void
  /** Blasts the world: what is left of a board that is down loses its posts, and falls. */
  strike(at: readonly [number, number, number], radius: number): void
  /** The palette bytes of its two faces. */
  colours(at: Standing): readonly [number, number]
}

const FULL = (cols: number, rows: number) => (2 ** (cols * rows) - 1) >>> 0

export function adHunt(boards: readonly BoardRecord[], o: HuntNeeds, tiles: (b: BoardRecord) => readonly [number, number]) {
  const all: Standing[] = boards.map((b) => ({ b, shape: shapeOf(b), seq: 0, stood: false, mask: 0, down: false, vacant: false }))
  const changed = new Set<Standing>()
  let seen = -1, sinceLay = LAY_EVERY, sinceLook = LOOK_EVERY
  const away = (s: Standing, eye: readonly number[]) => Math.hypot(s.shape.mid[0] - eye[0], s.shape.mid[1] - eye[1], s.shape.mid[2] - eye[2])
  const solid = (x: number, y: number, z: number) => o.kind(x, y, z) !== 0

  const forget = (s: Standing) => { s.seq = 0; s.stood = false; s.mask = 0; s.down = false; changed.delete(s) }
  const layNear = (eye: readonly number[]) => {
    const near: { s: Standing; d: number }[] = []
    for (const s of all) {
      const d = away(s, eye)
      if (s.seq) {
        const there = o.retained(s.seq)
        s.stood ||= there
        if (d > FORGET_PAST && (s.down || !there)) forget(s)
      } else if (d < LAY_WITHIN) near.push({ s, d })
    }
    near.sort((a, b) => a.d - b.d)
    for (const { s } of near.slice(0, LAY_MOST)) {
      s.vacant = o.counted(s.b.id)
      s.mask = FULL(...tiles(s.b))
      s.down = false
      s.seq = o.lay(boardEdit(s.b, o.colours(s)))
    }
  }
  /** Marks the boards an edit reached. Its own laying is no change to it: looking then would have the page make the city there, far off, for nothing. */
  const hear = () => {
    const now = o.done()
    if (now === seen) return
    if (seen >= 0 && now > seen) {
      for (const { box: e } of o.editsSince(seen)) for (const s of all) {
        const a = s.shape.box
        if (!s.seq || e[0] >= a[3] || e[3] <= a[0] || e[1] >= a[4] || e[4] <= a[1] || e[2] >= a[5] || e[5] <= a[2]) continue
        if (e.length === a.length && a.every((v, i) => v === e[i])) continue
        changed.add(s)
      }
    }
    seen = now
  }
  const look = () => {
    for (const s of changed) {
      s.stood ||= o.retained(s.seq)
      const left = standing(s.b, solid)
      s.mask = left.mask
      // (One that is down is still looked at: more of it may go, and its picture with that.)
      if (!s.stood || s.down || !(isDown(left.share, s.b.kind) || columnGone(s.b, solid))) continue
      s.down = true
      if (left.share) for (const { at, radius } of postsOf(s.b)) o.strike(at, radius)
      if (!o.counted(s.b.id)) o.count(s)
    }
    changed.clear()
  }
  return {
    all: all as readonly Standing[],
    away,
    step(dt: number, eye: readonly number[]) {
      sinceLay += dt; sinceLook += dt
      if (sinceLay >= LAY_EVERY) { sinceLay = 0; layNear(eye) }
      hear()
      if (changed.size && sinceLook >= LOOK_EVERY) { sinceLook = 0; look() }
    },
    /** The world is made whole again: every board is laid anew. */
    reset() {
      for (const s of all) forget(s)
      seen = -1; sinceLay = LAY_EVERY
    },
  }
}
export type AdHunt = ReturnType<typeof adHunt>
