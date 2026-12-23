// What the page needs to know of a figure's climbing clips (#2498): the way the body goes in each, and when its hands and
// feet are on what. The page takes the body along that way, bent to the real edge (`engine/page/traverse.ts`); the clip is
// then drawn about it. So one recording says both where the body is and what it looks like, and neither can slide on the other.
import type { CharacterAsset } from '../../engine/page/character-format.ts'
import type { Grip, Take, TakeName, Takes } from '../../engine/page/traverse.ts'
import { sampleClipPose } from './character-anim.ts'
import { forwardKinematics, limbRigFor } from './character-ik.ts'
import { TAKES, takeClip, type TakeMarks } from './climb-clips.ts'

const HZ = 30

/** The body's way through a clip, in cells: how far on, up and to the right of its edge a standing body's feet would be. */
function takeOf(asset: CharacterAsset, clip: number, marks: TakeMarks): Take {
  const n = asset.nodes.length, T = new Float32Array(n * 3), R = new Float32Array(n * 4), S = new Float32Array(n * 3), W = new Float32Array(n * 16)
  const rig = limbRigFor(asset), hips = asset.bones.hips * 16, palm = asset.rightHandPalmOffset
  const pose = (t: number) => { sampleClipPose(asset, asset.clips[clip], t, T, R, S); forwardKinematics(asset, T, R, S, W) }
  /** A joint on, up and to the right: the rig faces -Z. */
  const joint = (o: number): [number, number, number] => [-W[o + 14], W[o + 13], W[o + 12]]
  const seconds = Math.min(marks.to ?? Infinity, asset.clips[clip].duration)
  // The edge is where the first hand to come down is at that moment: its palm lies on the top, a little in from the face.
  const first = marks.grips.reduce<(typeof marks.grips)[number] | null>((a, g) => (!a || g.from < a.from ? g : a), null)
  let edge: [number, number, number] = [0, 0, 0]
  const handAt = (right: boolean, t: number) => { pose(t); const arm = right ? rig.armR : rig.armL; return arm ? joint(arm[2] * 16) : null }
  if (marks.edge) { pose(0); const at = joint(hips); edge = [at[0] + marks.edge.ahead, marks.edge.rise, at[2]] }
  else if (first) {
    const hand = handAt(first.right, first.from + 0.05)
    pose(marks.plant)
    if (hand) edge = [hand[0] - 1, hand[1] - palm, joint(hips)[2]]
  } else { pose(0); const at = joint(hips); edge = [at[0], 0, at[2]] }
  const count = Math.max(2, Math.round(seconds * HZ) + 1), way = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    pose(Math.min(seconds, i / HZ))
    const at = joint(hips)
    way[i * 3] = at[0] - edge[0]
    way[i * 3 + 1] = at[1] - asset.bounds.standHipYCells - edge[1]
    way[i * 3 + 2] = at[2] - edge[2]
  }
  const grips = marks.grips.flatMap((g): Grip[] => {
    const hand = handAt(g.right, (g.from + g.to) / 2)
    return hand ? [{ ...g, f: Math.max(0.6, hand[0] - edge[0]), r: hand[2] - edge[2] }] : []
  })
  // Up on something, the legs have it again once the hips are nearly as high as a standing body's, and in over the edge.
  let land = marks.land
  if (Number.isNaN(land)) { let i = Math.min(count - 1, Math.ceil(marks.plant * HZ)); while (i < count - 1 && !(way[i * 3 + 1] > -3 && way[i * 3] > 1.5)) i++; land = i / HZ }
  return { seconds, hz: HZ, way, plant: marks.plant, land, depth: marks.depth, floor: -edge[1], past: marks.past, grips, down: marks.down, low: marks.low }
}

const known = new WeakMap<CharacterAsset, { clips: number; takes: Takes; all: boolean }>()

/** Every take this figure has the clip for. Asked each frame, it measures one more each time: all of them at once is a dropped frame. */
export function takesOf(asset: CharacterAsset): Takes {
  let mine = known.get(asset)
  if (!mine || mine.clips !== asset.clips.length) known.set(asset, mine = { clips: asset.clips.length, takes: mine?.takes ?? {}, all: false })
  if (mine.all) return mine.takes
  for (const name of Object.keys(TAKES) as TakeName[]) {
    const clip = takeClip(asset, name)
    if (clip < 0 || mine.takes[name]) continue
    mine.takes = { ...mine.takes, [name]: takeOf(asset, clip, TAKES[name]!) }
    return mine.takes
  }
  mine.all = true
  return mine.takes
}
