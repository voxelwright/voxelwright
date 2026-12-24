// Which clip of a figure is which climbing move (#2498), and when its hands and feet are on what.
import type { CanonicalClipKey, CharacterAsset } from '../../engine/page/character-format.ts'
import type { TakeName } from '../../engine/page/traverse.ts'
import { TRAVERSAL_CLIPS, type TraversalClip } from './traversal-clips.ts'

/** When the hands and feet of a clip are on what it was recorded over (seconds into it), and how deep that was (cells). */
export interface TakeMarks {
  readonly clip: CanonicalClipKey
  /** When the first hand is on the edge, and when the feet are down past it or on top of it. */
  readonly plant: number
  /** (NaN: as soon as the hips are up on it.) */
  readonly land: number
  readonly depth: number
  /** Where its edge was: ahead of the hips as the clip starts, and over its floor. Without it, under the first hand to come down. */
  readonly edge?: { readonly ahead: number; readonly rise: number }
  /** Whether it comes down past what it goes over, not on top of it. */
  readonly past: boolean
  /** Each hand's hold, from and to. */
  readonly grips: readonly { readonly right: boolean; readonly from: number; readonly to: number }[]
  /** How much of the clip is played, where it is not all of it. */
  readonly to?: number
  readonly loop?: boolean
  /** A landing: when its feet meet the ground. A slide or a roll: from when to when it is right down. */
  readonly down?: number
  readonly low?: readonly [number, number]
  /** It keeps to the ground (a roll, a slide): how high its hips are over it is the clip's, and not the way the body goes. */
  readonly keepsLow?: boolean
}
/** When a body that landed or slid is up enough for its legs to have it again (seconds into the clip), where that is before its end. */
const UP: Partial<Record<CanonicalClipKey, number>> = { dropRoll: 1.62, landHeavy: 1.3, slide: 1.7 }

/** The takes that stay on the ground they start from. (A leap does not: the page has its flight.) */
const KEEPS_LOW: ReadonlySet<CanonicalClipKey> = new Set(['dropRoll', 'landHeavy', 'slide'])

/** A measured row of the traversal clips, as marks. */
function marksOf(clip: CanonicalClipKey, c: TraversalClip): TakeMarks {
  const past = c.height > 0 && c.landing !== null && c.depth < 9, held = c.handPlant !== null && c.handRelease !== null
  const grips = held ? [false, true].filter((right) => c.hand === 'both' || right === (c.hand === 'right')).map((right) => ({ right, from: c.handPlant!, to: c.handRelease! })) : []
  return {
    clip, past, grips, loop: c.loop, depth: c.depth * 10, plant: c.handPlant ?? c.footOn ?? 0, land: past ? c.landing! : c.height > 0 ? NaN : UP[clip] ?? c.landing ?? c.seconds,
    ...(c.height === 0 && c.landing !== null && { down: c.landing }), ...(c.low && { low: c.low }), ...(KEEPS_LOW.has(clip) && { keepsLow: true }),
    ...(c.height > 0 && { edge: { ahead: c.forward * 10, rise: c.height * 10 } }),
  }
}

/** A body behind its cover: on the ground, round and round, its hands on nothing. */
const behind = (clip: CanonicalClipKey): TakeMarks => ({ clip, plant: 0, land: 0, depth: 0, past: false, grips: [], loop: true, keepsLow: true })

export const TAKES: Partial<Record<TakeName, TakeMarks>> = {
  // `Vault Low Cover`: left hand down at 0.33 s, right from 1.1 s, over something 0.85 m high and 0.8 m deep, down at 1.4 s.
  vaultStep: { clip: 'vaultLow', plant: 0.33, land: 1.4, depth: 7, past: true, to: 1.6, grips: [{ right: false, from: 0.33, to: 1.13 }, { right: true, from: 1.13, to: 1.6 }] },
  coverStand: behind('coverStand'), coverSideL: behind('coverSideL'), coverSideR: behind('coverSideR'), coverLow: behind('coverLow'), coverLowL: behind('coverLowL'), coverLowR: behind('coverLowR'),
  ...Object.fromEntries(Object.entries(TRAVERSAL_CLIPS).map(([key, c]) => [key, marksOf(key as CanonicalClipKey, c)])),
}

/** Which clip of `asset` is the take called `name`, or -1. */
export const takeClip = (asset: CharacterAsset, name: TakeName): number => {
  const marks = TAKES[name]
  return marks ? asset.clipAliases[marks.clip] ?? -1 : -1
}

/** Where a clip is drawn at, `t` seconds into its move. */
export function takeTime(asset: CharacterAsset, name: TakeName, t: number): number {
  const marks = TAKES[name], clip = takeClip(asset, name)
  if (!marks || clip < 0) return 0
  const seconds = Math.min(marks.to ?? Infinity, asset.clips[clip].duration)
  return marks.loop ? ((t % seconds) + seconds) % seconds : Math.max(0, Math.min(seconds, t))
}
