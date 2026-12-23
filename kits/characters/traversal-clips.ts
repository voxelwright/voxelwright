// The takes that get a body over, onto and off things (#2498), as numbers the game can plan with: one row a clip,
// measured from the clip packed in `style-c.chr` on the Style C rig, 1.76 m tall. `kits/test/traversal-clips.mjs`
// measures every one again and fails when a row and its clip part; `--print` there writes the measured numbers out.
//
// The hips' own travel, up and along, is in each clip. Lengths are metres, times seconds from the clip's start.
// "Forward" is the way the body faces, and the obstacle is the one the take was made for: its near top edge is `forward`
// ahead of where the hips start and `height` over the ground the clip starts from. Where the hips are at any later time
// is the clip's own path. For another height or distance, move the body so the contacts below meet the real edge.
import type { CanonicalClipKey } from '../../engine/page/character-format.ts'

export type TraversalKey = Extract<CanonicalClipKey,
  | 'vaultSpeed' | 'vaultKong' | 'vaultStep' | 'mantleRun' | 'mantleHigh' | 'wallClimb' | 'wallUp' | 'ledgeHang' | 'ledgeClimb' | 'ledgeHop'
  | 'shimmyL' | 'shimmyR' | 'dropRoll' | 'landHeavy' | 'leap' | 'slide' | 'hoodSlide'>

export interface TraversalClip {
  /** The clip's name in the pack. */
  readonly name: string
  /** Its last frame meets its first (up to the way it has travelled), so it goes round. */
  readonly loop: boolean
  readonly seconds: number
  /** Speed of the hips over the ground, in metres a second: over the first sixth of a second, and over the last. Sideways for the shimmies, which gain about half a metre a round. */
  readonly entrySpeed: number
  readonly exitSpeed: number
  /** The obstacle's top over the ground the clip starts from, 0 for none, and how far it goes back. 9 is more than there is: a roof with no far side, a wall with no top. */
  readonly height: number
  readonly depth: number
  /** From the hips at the clip's start to the obstacle's near edge, along the way the body faces. With no obstacle, to where the hand goes down. */
  readonly forward: number
  /** The hips over the ground at the clip's start. `height - hipsUp` is the edge over the hips. */
  readonly hipsUp: number
  /**
   * Which hand bears the body, and when: from the first to the last frame of the first stretch in which its wrist is no
   * more than 22 cm before the near edge or 55 cm past it, and between 16 cm under the top and 24 cm over it ("both":
   * both wrists are). The wrist, not the palm: the game pins the hands.
   */
  readonly hand: 'left' | 'right' | 'both' | null
  readonly handPlant: number | null
  readonly handRelease: number | null
  /**
   * How much higher the body is at the end, where that is the point of it: what one round of the wall climb gains, or how much higher the
   * ledge a hop catches is (`handRelease` is then off the lower one and `handPlant` on the upper).
   */
  readonly rise?: number
  /** A slide or a roll: from when to when the hips are less than 0.5 m over the ground. */
  readonly low?: readonly [number, number]
  /** The first shoe on the obstacle, and the first frame of two in which its ball is within 9 cm of the top. */
  readonly foot: 'left' | 'right' | null
  readonly footOn: number | null
  /** The first shoe down again, the same way: on the ground past the obstacle, or after both shoes left it. */
  readonly landingFoot: 'left' | 'right' | null
  readonly landing: number | null
  /** A leap: the last frame before both shoes are more than 12 cm up, for the longest such stretch. */
  readonly takeOff?: number
}

export const TRAVERSAL_CLIPS: Readonly<Partial<Record<TraversalKey, TraversalClip>>> = {
  vaultStep: { name: 'Vault Step', loop: false, seconds: 2, entrySpeed: 3, exitSpeed: 3, height: 0.95, depth: 0.3, forward: 2.53, hipsUp: 0.86, hand: 'left', handPlant: 0.87, handRelease: 1.2, foot: 'left', footOn: 0.85, landingFoot: 'right', landing: 1.27 },
  wallClimb: { name: 'Wall Climb', loop: false, seconds: 3.6, entrySpeed: 5.3, exitSpeed: 0.2, height: 2.5, depth: 9, forward: 4.35, hipsUp: 0.85, hand: 'both', handPlant: 0.98, handRelease: 2.47, foot: 'left', footOn: 2.02, landingFoot: null, landing: null },
  mantleHigh: { name: 'Mantle High', loop: false, seconds: 3, entrySpeed: 4.3, exitSpeed: 0.9, height: 1.7, depth: 9, forward: 3.2, hipsUp: 0.83, hand: 'both', handPlant: 0.82, handRelease: 1.63, foot: 'left', footOn: 1.77, landingFoot: null, landing: null },
  ledgeHop: { name: 'Ledge Hop Up', loop: false, seconds: 0.933, entrySpeed: 0.3, exitSpeed: 0.3, height: 2.5, depth: 9, forward: 0.36, hipsUp: 1.57, hand: 'both', handPlant: 0.53, handRelease: 0.35, rise: 0.9, foot: null, footOn: null, landingFoot: null, landing: null },
  ledgeClimb: { name: 'Ledge Climb Up', loop: false, seconds: 2.6, entrySpeed: 0.2, exitSpeed: 0.3, height: 2.5, depth: 9, forward: 0.36, hipsUp: 1.57, hand: 'both', handPlant: 0, handRelease: 0.8, foot: 'right', footOn: 1.2, landingFoot: null, landing: null },
  ledgeHang: { name: 'Ledge Hang', loop: true, seconds: 2.2, entrySpeed: 0, exitSpeed: 0.1, height: 2.5, depth: 9, forward: 0.36, hipsUp: 1.57, hand: 'both', handPlant: 0, handRelease: 2.2, foot: null, footOn: null, landingFoot: null, landing: null },
  wallUp: { name: 'Wall Up', loop: true, seconds: 1.5, entrySpeed: 0.4, exitSpeed: 0.4, height: 9, depth: 9, forward: 0.42, hipsUp: 2.09, hand: null, handPlant: null, handRelease: null, rise: 0.86, foot: null, footOn: null, landingFoot: null, landing: null },
  vaultSpeed: { name: 'Vault Speed', loop: false, seconds: 1.2, entrySpeed: 5.9, exitSpeed: 5, height: 0.95, depth: 0.3, forward: 2.67, hipsUp: 0.88, hand: 'left', handPlant: 0.33, handRelease: 0.52, foot: null, footOn: null, landingFoot: 'left', landing: 0.75 },
  mantleRun: { name: 'Mantle Run', loop: false, seconds: 1.4, entrySpeed: 5.4, exitSpeed: 4.1, height: 1, depth: 9, forward: 3.38, hipsUp: 0.87, hand: 'both', handPlant: 0.48, handRelease: 0.62, foot: 'right', footOn: 0.67, landingFoot: null, landing: null },
  vaultKong: { name: 'Vault Kong', loop: false, seconds: 1.333, entrySpeed: 5.8, exitSpeed: 4.8, height: 0.95, depth: 0.3, forward: 2.96, hipsUp: 0.92, hand: 'both', handPlant: 0.35, handRelease: 0.53, foot: null, footOn: null, landingFoot: 'left', landing: 0.85 },
  dropRoll: { name: 'Drop Roll', loop: false, seconds: 2.067, entrySpeed: 2.2, exitSpeed: 4.6, height: 0, depth: 0, forward: 0, hipsUp: 3.44, hand: null, handPlant: null, handRelease: null, rise: -2.59, low: [0.75, 1.25], foot: null, footOn: null, landingFoot: 'left', landing: 0.42 },
  landHeavy: { name: 'Land Heavy', loop: false, seconds: 1.867, entrySpeed: 0.3, exitSpeed: 0.2, height: 0, depth: 0, forward: 0.45, hipsUp: 2.9, hand: 'right', handPlant: 0.58, handRelease: 1.07, rise: -1.96, foot: null, footOn: null, landingFoot: 'left', landing: 0.32 },
  slide: { name: 'Slide', loop: false, seconds: 1.933, entrySpeed: 7.1, exitSpeed: 4.8, height: 0, depth: 0, forward: 0, hipsUp: 0.87, hand: null, handPlant: null, handRelease: null, low: [0.7, 1.35], foot: null, footOn: null, landingFoot: null, landing: null },
  hoodSlide: { name: 'Hood Slide', loop: false, seconds: 1.533, entrySpeed: 5.6, exitSpeed: 3.3, height: 0.95, depth: 1.6, forward: 2.67, hipsUp: 0.88, hand: 'right', handPlant: 0.6, handRelease: 0.8, foot: null, footOn: null, landingFoot: 'left', landing: 1.27 },
  shimmyL: { name: 'Ledge Shimmy Left', loop: true, seconds: 1, entrySpeed: 0.5, exitSpeed: 0.5, height: 2.5, depth: 9, forward: 0.36, hipsUp: 1.51, hand: null, handPlant: null, handRelease: null, foot: null, footOn: null, landingFoot: null, landing: null },
  shimmyR: { name: 'Ledge Shimmy Right', loop: true, seconds: 1, entrySpeed: 0.6, exitSpeed: 0.5, height: 2.5, depth: 9, forward: 0.36, hipsUp: 1.46, hand: null, handPlant: null, handRelease: null, foot: null, footOn: null, landingFoot: null, landing: null },
  leap: { name: 'Running Leap', loop: false, seconds: 1.633, entrySpeed: 6.5, exitSpeed: 5.5, height: 0, depth: 0, forward: 0, hipsUp: 0.85, hand: null, handPlant: null, handRelease: null, foot: null, footOn: null, landingFoot: 'right', landing: 1.17, takeOff: 0.58 },
}
