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

// A main-page L0 tile can arrive after the grass sampled coarse ground.
// Notify live patches only. A renderer created later samples the new rule
// on its first fill, and a worker has no patch to invalidate.
type Arrival = (x: number, z: number, side: number) => void
const patches = new Set<Arrival>()

export function watchGrassGround(arrive: Arrival): () => void {
  patches.add(arrive)
  return () => patches.delete(arrive)
}

export function grassGroundArrived(x: number, z: number, side: number): void {
  for (const arrive of patches) arrive(x, z, side)
}
