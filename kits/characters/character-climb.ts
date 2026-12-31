// The body on its way over from the seat beside the driver's to the wheel (#2447). It sits as the driver does and is
// carried across by its root; here the hips come up off the seat, the back bends under the roof, and each foot is led
// over the middle of the car. `engine/page/car-climb.ts` says when. The hands are fitted afterwards.
import type { PersonCarEntryAnim } from '../../engine/page/people.ts'
import { climbFeet, climbHips, climbRise } from '../../engine/page/car-climb.ts'
import type { CharacterAnimInstance } from './character-anim.ts'
import { forwardKinematics, limbRigFor, rotateNodeModelAxis, solveTwoBone, translateNodeModel } from './character-ik.ts'

/** How far the hips come up (world cells): over a handbrake and the edges of both seats. */
const RISE_CELLS = 1.9
/** How high a foot goes over the middle of the car, and how far back from the pedals it is drawn there. */
const FOOT_LIFT_CELLS = 3.6, FOOT_BACK_CELLS = 2.6
/** What is left between the top of the head and the roof (world cells). */
const UNDER_ROOF_CELLS = 0.3

export function climbOver(inst: CharacterAnimInstance, climb: NonNullable<PersonCarEntryAnim['climb']>): void {
  const { asset, model: m, worldMats: wm, localT, localR, localS } = inst, rig = limbRigFor(asset)
  const { u, over, room } = climb, rise = climbRise(u)
  if (rig.hips < 0 || !(over > 0)) return
  const scale = Math.hypot(m[0], m[1], m[2]) || 1, across = over / scale, gone = climbHips(u), feet = climbFeet(u)
  const joint = (node: number): [number, number, number] => [wm[node * 16 + 12], wm[node * 16 + 13], wm[node * 16 + 14]]
  const legs = [[rig.legL, feet.left], [rig.legR, feet.right]] as const
  const rests = legs.map(([leg]) => leg && { ankle: joint(leg[2]), hip: joint(leg[0]), knee: joint(leg[1]) })

  translateNodeModel(asset, wm, localT, rig.hips, 0, RISE_CELLS / scale * rise, 0)
  forwardKinematics(asset, localT, localR, localS, wm)
  const spine = rig.spine[0]
  if (spine !== undefined && rig.head >= 0 && rise > 0) {
    // The model stands on the seat's floor, let down into it by what a seated body is (`writeCharacterModelMatrix`).
    const roof = (room - UNDER_ROOF_CELLS) / scale + asset.bounds.seatHipYCells * 0.42 - rig.crown
    const s = joint(spine), h = joint(rig.head), dy = h[1] - s[1], dz = h[2] - s[2], long = Math.hypot(dy, dz)
    // How far over forward the head has to go to be under the roof, and a little for the look of it.
    const now = Math.atan2(-dz, dy), needs = Math.acos(Math.max(0.35, Math.min(1, (roof - s[1]) / long)))
    const bend = Math.max(0.3, Math.min(1, needs - now)) * rise
    rotateNodeModelAxis(asset, wm, localR, spine, 1, 0, 0, -bend)
    if (rig.neck >= 0) rotateNodeModelAxis(asset, wm, localR, rig.neck, 1, 0, 0, bend * 0.4)
    forwardKinematics(asset, localT, localR, localS, wm)
    // The shoulders lead the way to the wheel.
    rotateNodeModelAxis(asset, wm, localR, spine, 0, 0, 1, 0.22 * rise)
    forwardKinematics(asset, localT, localR, localS, wm)
    // Under a low roof they slide over more than they climb.
    const over = Math.min(RISE_CELLS / scale * rise, wm[rig.head * 16 + 13] - roof)
    if (over > 0) {
      translateNodeModel(asset, wm, localT, rig.hips, 0, -over, 0)
      forwardKinematics(asset, localT, localR, localS, wm)
    }
  }
  legs.forEach(([leg, [done, lift]], i) => {
    const rest = rests[i]
    if (!leg || !rest) return
    // The driver sits on the left: a foot not yet over is still out to the right of the hips that are.
    const { ankle, hip, knee } = rest
    solveTwoBone(asset, wm, localR, leg, ankle[0] + (gone - done) * across, ankle[1] + FOOT_LIFT_CELLS / scale * lift, ankle[2] + FOOT_BACK_CELLS / scale * lift,
      knee[0] - hip[0], knee[1] - hip[1], knee[2] - hip[2], 1)
  })
  forwardKinematics(asset, localT, localR, localS, wm)
}
