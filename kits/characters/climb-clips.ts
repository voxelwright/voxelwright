// Which clip of a figure is which climbing move (#2498), and when its hands and feet are on what.
import type { CanonicalClipKey, CharacterAsset } from '../../engine/page/character-format.ts'
import type { TakeName } from '../../engine/page/traverse.ts'

/** When the hands and feet of a clip are on what it was recorded over (seconds into it), and how deep that was (cells). */
export interface TakeMarks {
  readonly clip: CanonicalClipKey
  /** When the first hand is on the edge, and when the feet are down past it or on top of it. */
  readonly plant: number
  readonly land: number
  readonly depth: number
  /** Whether it comes down past what it goes over, not on top of it. */
  readonly past: boolean
  /** Each hand's hold, from and to. */
  readonly grips: readonly { readonly right: boolean; readonly from: number; readonly to: number }[]
  /** How much of the clip is played, where it is not all of it. */
  readonly to?: number
  readonly loop?: boolean
}

export const TAKES: Partial<Record<TakeName, TakeMarks>> = {
  // `Vault Low Cover`: left hand down at 0.33 s, right from 1.1 s, over something 0.85 m high and 0.8 m deep, down at 1.4 s.
  vaultStep: { clip: 'vaultLow', plant: 0.33, land: 1.4, depth: 7, past: true, to: 1.6, grips: [{ right: false, from: 0.33, to: 1.13 }, { right: true, from: 1.13, to: 1.6 }] },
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
