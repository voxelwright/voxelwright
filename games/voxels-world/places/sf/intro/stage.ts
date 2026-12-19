// Where the chase hands a moment of itself to a piece it does not own (a fallen load, a smash-through, a trial). A
// piece registers here and the chase (features/intro.ts) steps it every tick while the player drives.
import type { Scene } from './act-zero.ts'
import type { IntroInit, IntroStreet } from '../features/intro.ts'

/** One tick as a piece sees it. The object is reused: copy what is kept. Cells, cells a second, seconds of the world. */
export interface StageFrame {
  dt: number
  clock: number
  scene: Scene
  world: Pick<IntroInit, 'lay' | 'roadTop' | 'ready' | 'solid'>
  street: IntroStreet
  car: { at: readonly number[]; front: readonly number[]; speed: number; feet: number }
  /** The chase's police (street ids; `street.where` gives their places). */
  police: readonly number[]
  /** Tells the opening's listeners (beats.ts) that something happened. */
  emit(kind: string, note?: string): void
  /** Makes a street car the piece spawned one of the chase's police: it sees, is on the map, and goes on a retry. */
  adopt(id: number): void
}

export interface StagePiece {
  step(frame: StageFrame): void
  /** The player is put back to a beat: take away what would be in the way, or would not be there on a first try. */
  reset(): void
  /** The opening is over (after a `reset`): the street is as it was before it, and no more steps come. */
  clear?(): void
  /** True while this piece blocks the ramp's bottom itself, so the chase sends no cruiser across it. */
  ownsCutoff?(): boolean
}

const pieces = new Set<StagePiece>()
/** A piece that throws is told of and left out from then on: it must never stop the chase. */
const each = (what: string, fn: (p: StagePiece) => void) => {
  for (const p of pieces) try { fn(p) } catch (e) { console.error(`intro stage ${what}`, e); pieces.delete(p) }
}

export const introStage = {
  add(piece: StagePiece): () => void { pieces.add(piece); return () => { pieces.delete(piece) } },
  step(frame: StageFrame): void { each('step', (p) => p.step(frame)) },
  reset(): void { each('reset', (p) => p.reset()) },
  /** The run was delivered, skipped or given up. The pieces are let go of: a new opening adds its own. */
  end(): void { each('reset', (p) => p.reset()); each('clear', (p) => p.clear?.()); pieces.clear() },
  ownsCutoff(): boolean { let own = false; each('cutoff', (p) => { own ||= !!p.ownsCutoff?.() }); return own },
}
