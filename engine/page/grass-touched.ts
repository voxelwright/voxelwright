// What was laid in the world since the grass last looked (grass.ts `touched`), kept bounded while no grass is drawn.
import type { CellBox } from './grass.ts'

/** More than this and the whole patch is asked again, once: on phones and in `min` nothing ever takes them off the list. */
export const MOST_TOUCHED = 32

/** A room's or a shopfront's cells change the grass only where they are: its heights are the ground's rule, not the edits'. */
export function touchGrass(state: { grassNeedsRefresh: boolean; grassTouched: CellBox[] }, box: CellBox): void {
  if (state.grassNeedsRefresh) return
  if (state.grassTouched.length < MOST_TOUCHED) { state.grassTouched.push(box); return }
  state.grassTouched.length = 0
  state.grassNeedsRefresh = true
}
