/**
 * Puts the motion set on the body a player wears (#2498): fetched once, then a take a frame, so that nobody's frame waits.
 * The set is made on the donor pack's rig. Another body wears it as it borrows a clip, turned for its own joints.
 */
import type { CharacterAsset, CharacterClip } from '../../engine/page/character-format.ts'
import { sampleClipPose } from './character-anim.ts'
import { retargetClip } from './character-borrow.ts'
import { clipsOf, indexMotion, motionOf, withMotion, type MotionIndex } from './motion-match.ts'
import { parseMotionSet, type MotionSet } from './motion-set.ts'

/** A model on the graphics card: its asset is replaced by one that knows more clips, as borrowing does. */
export interface Wears { asset: CharacterAsset }

interface Fitting { readonly on: Wears; readonly clips: CharacterClip[]; work: Generator<void, MotionIndex> | null }

/** `get` fetches the set's file. `step`, once a frame, takes the player's model and the donor pack's, whichever have loaded. */
export function motionWear(get: () => Promise<ArrayBuffer>): { step(player: Wears | undefined, donor: CharacterAsset | undefined): void; readonly error: string | null } {
  let set: MotionSet | null = null, asked = false, error: string | null = null, made: CharacterAsset | null = null, fitting: Fitting | null = null
  return {
    get error() { return error },
    step(player, donor) {
      if (!player || !donor || error || motionOf(player.asset)) return
      const { bones } = player.asset
      if (bones.hips < 0 || bones.leftFoot < 0 || bones.rightFoot < 0) return
      if (!asked) { asked = true; get().then((file) => { set = parseMotionSet(file) }).catch((e) => { error = `the motion set: ${e instanceof Error ? e.message : String(e)}` }) }
      if (!set) return
      try {
        // (Its takes on the rig they were made on, which only that pack's own body and the ones to be turned from it need.)
        made ??= { ...donor, clips: clipsOf(donor, set) }
        if (fitting?.on !== player) { fitting = { on: player, clips: player.asset.name === made.name ? [...made.clips] : [], work: null }; return }
        const { clips } = fitting
        if (clips.length < set.takes.length) {
          const clip = retargetClip(player.asset, made, clips.length)
          if (!clip) throw new Error(`${player.asset.name} has no hips the set's could turn`)
          clips.push(clip)
          return
        }
        fitting.work ??= indexMotion(player.asset, set, clips, sampleClipPose, player.asset.bounds.standHipYCells / Math.max(1e-3, made.bounds.standHipYCells))
        const { done, value } = fitting.work.next()
        if (!done) return
        player.asset = withMotion(player.asset, clips, value)
        fitting = null
      } catch (e) { error = `the motion set: ${e instanceof Error ? e.message : String(e)}`; fitting = null }
    },
  }
}
