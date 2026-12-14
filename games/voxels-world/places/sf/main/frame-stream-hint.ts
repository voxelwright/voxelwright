// Look-ahead streaming while the eye travels: the road ahead is predicted from the map and the wheel, the world and the
// far model are told what will be wanted, and that corridor's tiles are warmed before the eye reaches them.
import { roadblocks, RoadGraphStreamPredictor } from '../../../../../engine/page/road-stream.ts'
import { clearCorridor, warm } from '../../../../../engine/page/bay.ts'
import { M, type PlayHooks } from '../../../../../engine/page/main/types.ts'
import type { View } from '../../../../../engine/page/march.ts'
import type { FrameLoopDeps } from './frame-loop-contract.ts'

type MapData = Parameters<RoadGraphStreamPredictor['predict']>[0]
type Wheel = NonNullable<PlayHooks['alive']['wheelDrive']>

export function createStreamHint(world: FrameLoopDeps['world'], farModel: FrameLoopDeps['farModel']) {
  const predictor = new RoadGraphStreamPredictor()
  let lastYaw = 0, predictionAt = 0, warmAt = 0, warming = false
  return {
    /** The eye is travelling: predict afresh at most every 60 ms, and warm at most every 300 ms, one warm at a time. */
    follow(now: number, v: View, mapData: MapData, eyeVelocity: readonly [number, number], wheel: Wheel | null | undefined) {
      if (now < predictionAt) return
      const yaw = Math.atan2(v.forward[0], -v.forward[2]), turn = yaw - lastYaw
      const hint = predictor.predict(mapData, {
        x: v.eye[0] / M, z: v.eye[2] / M, vx: eyeVelocity[0] / M, vz: eyeVelocity[1] / M,
        lookX: v.forward[0], lookZ: v.forward[2], roadblocks, line: world.raceLine,
        yawRate: predictionAt ? Math.atan2(Math.sin(turn), Math.cos(turn)) * 1000 / (now - predictionAt + 60) : 0,
        steer: wheel?.steer ?? 0, brake: wheel?.brake ?? 0, handbrake: !!wheel?.handbrake,
      })
      lastYaw = yaw; predictionAt = now + 60
      world.setStreamHint(hint)
      farModel.setStreamHint?.(hint)
      if (!warming && now >= warmAt) {
        warming = true; warmAt = now + 300
        void warm(v.eye[0], v.eye[2], 1100, undefined, hint).catch(() => {}).finally(() => { warming = false })
      }
    },
    /** Nothing to look ahead for: drop the hint and the warmed corridor, once. */
    stop() {
      if (!world.streamHint) return
      world.setStreamHint(null)
      farModel.setStreamHint?.(null)
      predictionAt = 0
      clearCorridor()
    },
  }
}
