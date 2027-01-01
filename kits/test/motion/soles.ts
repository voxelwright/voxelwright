// How deep the drawn, skinned shoes go into what a body lands on (#3138): the page's mover on the real core, with the
// page's own ground sampler. Used by `roof-soles.ts`.
import { footGroundAt, type FootGroundCore } from '../../../engine/page/foot-ground.ts'
import type { Person } from '../../../engine/page/people.ts'
import { sampleClipPose } from '../../characters/character-anim.ts'
import { limbRigFor } from '../../characters/character-ik.ts'
import { takesOf } from '../../characters/character-takes.ts'
import { wearMotion } from '../../characters/motion-match.ts'
import { parseMotionSet } from '../../characters/motion-set.ts'
import { file, roster } from './cast.mjs'
import { FLOOR, START, course } from './course.mjs'
import { shoeVertices } from './skin.mjs'

export type Height = (x: number, z: number) => number
export type Box = [number, number, number, number, number, number]
type Sampler = typeof footGroundAt

const dressed = new Map<string, ReturnType<typeof wearMotion>>()
/** One of the cast with the recorded takes on, as the page has them. */
export function worn(name: string): ReturnType<typeof wearMotion> {
  const kept = dressed.get(name)
  if (kept) return kept
  const pack = roster.find(a => a.name === name)
  if (!pack) throw new Error(`no character ${name}`)
  const asset = wearMotion(pack, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
  // (The takes are cut a few at a time.)
  for (let i = 0; i < 24; i++) takesOf(asset)
  dressed.set(name, asset)
  return asset
}

export interface Walk {
  who?: string
  fps?: number
  seconds: number
  /** Blocks over the pad, and how far ahead the pad goes (course.mjs). */
  blocks?: Box[]
  floor?: number
  keys: (t: number, ahead: number) => string[]
  /** The top of what is under a shoe, over the pad (cells; x to the right, z ahead of the start). */
  top: Height
  /** Where the map's own ground is, over the pad. Left out, it is the course core's, some 35 m down: a roof. */
  map?: Height
  sampler?: Sampler
  cars?: unknown
}
/** Of each shoe, in cm: its lowest vertex over the `top` under it, and over the pad (`world`). `asks`: ground samples. */
export interface Frame { t: number; aloft: boolean; at: number[]; soles: [number, number]; world: [number, number]; asks: number; model: Float32Array; joints: Float32Array; anchor: number[] }

export function walk({ who = 'player-one', fps = 60, seconds, blocks = [], floor = 700, keys, top, map, sampler = footGroundAt, cars = null }: Walk): Frame[] {
  const asset = worn(who), rig = limbRigFor(asset), shoes = shoeVertices(asset, rig)
  const V = asset.staticVertices, S = V.length / asset.vertexCount
  let asks = 0, ground: FootGroundCore | null = null
  const c = course({
    asset, fps, floor, blocks, cars,
    beforePose(p: Person) {
      if (!p) return
      // (As `people.ts` does: only who has no ground of their own, a car's roof say.)
      if (p.footGround !== undefined) return
      const core = ground ??= {
        ground_at: map ? (x: number, z: number) => FLOOR + map(x + 0.5 - START[0], START[1] - z - 0.5) - 1 : c.core.ground_at,
        feet_at: map ? (x: number, z: number) => FLOOR + map(x + 0.5 - START[0], START[1] - z - 0.5) : c.core.feet_at,
        world_under: c.core.world_under, world_road_top: c.core.world_road_top,
      }
      p.footGround = (x, z, y) => { asks++; return sampler(core, x, z, y) }
    },
  } as never)
  const out: Frame[] = []
  let ahead = 0
  for (let i = 0; i < seconds * fps; i++) {
    asks = 0
    const now = c.step(keys(i / fps, ahead)), J = now.inst.currJoints, m = now.inst.model
    ahead = now.at[2]
    const world: [number, number] = [Infinity, Infinity]
    const soles = shoes.map((list: number[], k: number) => {
      let low = Infinity
      for (const v of list) {
        const x = V[v * S], y = V[v * S + 1], z = V[v * S + 2]
        let a = 0, b = 0, d = 0, sum = 0
        for (let n = v * 4; n < v * 4 + 4; n++) {
          const w = asset.skinWeights[n], j = asset.skinJoints[n] * 16
          if (!w) continue
          sum += w
          a += w * (J[j] * x + J[j + 4] * y + J[j + 8] * z + J[j + 12])
          b += w * (J[j + 1] * x + J[j + 5] * y + J[j + 9] * z + J[j + 13])
          d += w * (J[j + 2] * x + J[j + 6] * y + J[j + 10] * z + J[j + 14])
        }
        a /= sum; b /= sum; d /= sum
        const wx = m[0] * a + m[4] * b + m[8] * d + m[12] + now.anchor[0]
        const wy = m[1] * a + m[5] * b + m[9] * d + m[13] + now.anchor[1]
        const wz = m[2] * a + m[6] * b + m[10] * d + m[14] + now.anchor[2]
        world[k] = Math.min(world[k], 10 * (wy - FLOOR))
        low = Math.min(low, 10 * (wy - FLOOR - top(wx - START[0], START[1] - wz)))
      }
      return low
    }) as [number, number]
    out.push({ t: now.t, aloft: !!(now.p as Person | null)?.aloft, at: now.at, soles, world, asks, model: m.slice(), joints: J.slice(), anchor: now.anchor })
  }
  return out
}

/** The frames from the last touchdown on, a second of them. */
export function landing(frames: Frame[], fps: number): Frame[] {
  const from = frames.findLastIndex(f => f.aloft) + 1
  if (!from || from >= frames.length) throw new Error('the body never landed')
  return frames.slice(from, from + fps)
}
export const deepest = (frames: Frame[]): number => Math.min(...frames.flatMap(f => f.soles))

const level = (h: number): Height => () => h
/** The everyday landings, each on a flat top `high` cells over the pad (0: on the pad). */
export const LANDINGS: Record<string, Walk> = {
  'standing jump': { seconds: 2.4, top: level(0), keys: t => t >= 0.5 && t < 0.6 ? ['Space'] : [] },
  'running jump': { seconds: 3, top: level(0), keys: t => t >= 1 && t < 1.1 ? ['KeyW', 'Space'] : ['KeyW'] },
  // (Off the pad's end onto a slab 1.2 m lower, still running until it is over the edge.)
  'drop of 1.2 m': { seconds: 3.6, floor: 60, blocks: [[-60, -16, 60, 60, -12, 600]], top: (_x, z) => z < 60 ? 0 : -12, keys: (_t, ahead) => ahead < 61 ? ['KeyW'] : [] },
}
